/**
 * Reading a rendered Home page the way a person reads it: by the records it
 * shows, in the order it shows them, with the words, dates and destinations
 * each of them actually carries.
 *
 * Every Home element a test needs to name carries its own stable hook, written
 * where the element is rendered: a row carries `data-row` and the escaped
 * stored id of the record it shows, a field carries the name of the fact it
 * prints, a summary card carries its own key and the number it prints, a group
 * carries its fragment id and an actionable anchor carries the action it
 * performs. The reader below reads those hooks and nothing else, so no
 * assertion has to know a class name, a page position or an exact markup
 * string; a page restyled tomorrow still reads the same. Escaping and injection
 * checks stay on the raw HTML, which each element keeps in `outer`.
 *
 * The Home page's agenda groups carry the reference's short display labels
 * (Overdue, Due soon, Waiting, High-priority tasks, …) while their fragments
 * keep the selector's stable names, so a test that wants one group names it by
 * the fragment id the page itself links to.
 */
import assert from "node:assert/strict";
import { Page, attrOf, fragmentOf, readDisclosure, visibleText, type PageElement } from "./page-reader.ts";
import {
  computedPixel,
  computedStyle,
  computedTokens,
  LAYOUT_EPSILON,
  renderedBox,
  sameComputedColor,
  computedColorAlpha,
  usedTracks,
  type Box,
  type BrowserPage,
  type PageOptions,
} from "./browser-styles.ts";
import { cascadeStyle } from "./stylesheet.ts";
import type { Locator } from "playwright-core";

/** The selector's section title as the stable fragment id Home renders. */
export const HOME_GROUP_IDS: Readonly<Record<string, string>> = Object.freeze({
  "Overdue tasks": "overdue",
  "Tasks due soon": "due-soon",
  "Waiting tasks": "waiting",
  "High-priority tasks": "high-priority",
  "Open blockers": "blockers",
  "Open questions": "questions",
  "Open commitments": "commitments",
  "Open waiting items": "waiting-items",
  "Open follow-ups": "follow-ups",
  "Recent activity": "recent-activity",
  "Engagements in progress": "engagements",
});

/** The selector title a group fragment id stands for. */
export function homeGroupTitle(id: string): string {
  const title = Object.keys(HOME_GROUP_IDS).find((name) => HOME_GROUP_IDS[name] === id);
  return title ?? id;
}

/** The fragment id for a selector section title. */
export function homeGroupId(title: string): string {
  const id = HOME_GROUP_IDS[title];
  if (id === undefined) throw new Error(`unknown Home group ${title}`);
  return id;
}

/** One fact a row prints: the words it shows and, when it has one, its day. */
export interface HomeField {
  /** The field's name, as the renderer marked it (`title`, `owner`, `date`, …). */
  readonly name: string;
  /** The field's visible text, decoded and whitespace-collapsed. */
  readonly text: string;
  /** The machine-readable `datetime` inside the field, or "". */
  readonly datetime: string;
  /** The field's first anchor destination, or "". */
  readonly href: string;
  /** The element itself, for a test that wants its raw markup or its tone. */
  readonly element: PageElement;
}

/** One record Home shows: its stored id and every fact its own row carries. */
export interface HomeRow {
  /** The stored record id, decoded; an activity row carries its event id. */
  readonly id: string;
  /** Every fact inside this row, in document order, each one named. */
  readonly fields: readonly HomeField[];
  /** Every anchor inside this row, in document order. */
  readonly links: readonly { readonly text: string; readonly href: string; readonly action: string }[];
  /** The raw markup of this row, for escaping and injection checks. */
  readonly outer: string;
}

/** One summary card: its key, the number it prints and where it goes. */
export interface HomeCard {
  readonly card: string;
  readonly count: number;
  /** The card's destination, or "" for an inert zero card. */
  readonly href: string;
  /** The fragment the destination names, resolved inside this document, or "". */
  readonly target: string;
  /** The card's visible text with its number left out, such as `Overdue task`. */
  readonly label: string;
  readonly hint: string;
  /** The exact ISO days its marked range names, in order, or none. */
  readonly rangeDays: readonly string[];
  /** The words that same range shows, e.g. `22 Dec 2026 – 29 Dec 2026`. */
  readonly rangeText: string;
  readonly outer: string;
}

/** One agenda group: the fragment id it carries, its rows and its day range. */
export interface HomeGroup {
  readonly id: string;
  /** The group's own heading text, such as `Overdue`. */
  readonly heading: string;
  /**
   * The semantic tone its heading indicator carries, such as `neutral`, or ""
   * when the heading draws a plain undecorated dot. Read from the decoration
   * inside that heading alone, so a row's own chip never answers for it.
   */
  readonly indicatorTone: string;
  readonly rows: readonly HomeRow[];
  /** The `datetime` values of the group's range endpoints, in order. */
  readonly range: readonly string[];
  readonly outer: string;
}

/** One companion panel: Recent activity or the unfinished engagements. */
export interface HomePanel {
  readonly panel: string;
  readonly heading: string;
  readonly rows: readonly HomeRow[];
  /** The panel's disclosures, each with its own summary and open state. */
  readonly disclosures: readonly {
    readonly summary: string;
    readonly open: boolean;
    readonly rows: readonly HomeRow[];
  }[];
  readonly outer: string;
}

/** One read Home page: every part a test asserts, in the page's own order. */
export interface Home {
  readonly page: Page;
  readonly cards: readonly HomeCard[];
  /** Every agenda group, in the order the page draws them. */
  readonly groups: readonly HomeGroup[];
  /** The fragment ids the agenda draws, in order. */
  readonly groupOrder: readonly string[];
  /** The agenda panel's rows across every group, in document order. */
  readonly agendaRows: readonly HomeRow[];
  /** The companion panels, Recent activity first when both are drawn. */
  readonly panels: readonly HomePanel[];
  /** The activity feed's rows shown before its disclosure, in order. */
  readonly activityRows: readonly HomeRow[];
  /** The activity rows inside the closed earlier-events disclosure, in order. */
  readonly earlierActivityRows: readonly HomeRow[];
  /** The disclosure's summary text, such as `1 earlier event`, or "". */
  readonly earlierSummary: string;
  /** True when the disclosure carrying the earlier events is open. */
  readonly earlierOpen: boolean;
  /** The engagements panel's rows, in order. */
  readonly engagementRows: readonly HomeRow[];
}

/**
 * An element's visible words with any `aria-hidden` decoration left out, so an
 * owner field reads the full stored name rather than the avatar's initials.
 */
function textOf(element: PageElement): string {
  const hidden: string[] = [];
  const collect = (scope: PageElement) => {
    for (const child of scope.children) {
      if (attrOf(child, "aria-hidden") !== "true") {
        collect(child);
        continue;
      }
      const piece = visibleText(child);
      if (piece !== "") hidden.push(piece);
    }
  };
  collect(element);
  let text = visibleText(element);
  for (const piece of hidden) {
    const at = text.indexOf(piece);
    if (at >= 0) text = text.slice(0, at) + text.slice(at + piece.length);
  }
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Whether an element actually shows the record: words a person can read, or a
 * link they can follow. A row that keeps its hook but has lost its content
 * shows nothing, so it must not read as a record.
 */
function displaysContent(page: Page, element: PageElement): boolean {
  if (visibleText(element) !== "") return true;
  return page.links(element).some((anchor) => visibleText(anchor) !== "");
}

/**
 * One element's own fact, read from the hook the renderer wrote on it. The
 * renderer marks every fact it prints with `data-field`, where the element is
 * rendered, so a restyle that reorders classes or attributes cannot change
 * which fact a test reads. Nothing here infers a fact from a class name or a
 * page position.
 */
function fieldOf(element: PageElement): HomeField {
  const time = element.children.find((child) => child.tag === "time");
  return {
    name: attrOf(element, "data-field"),
    text: textOf(element),
    datetime: attrOf(time, "datetime"),
    href: element.tag === "a" ? element.href ?? "" : element.children.find((child) => child.tag === "a")?.href ?? "",
    element,
  };
}

/**
 * The stored id a row shows: its own hook when the renderer marks one, and
 * otherwise the id its title element carries, or the record its title links to.
 */
function recordIdOf(page: Page, element: PageElement): string {
  if (!displaysContent(page, element)) return "";
  return attrOf(element, "data-record-id");
}

/** The named facts inside one row, marked where the renderer marks them. */
/** The named facts inside one row, in document order, each read by its hook. */
function fieldsIn(page: Page, element: PageElement): HomeField[] {
  return page.within(element, "data-field").map(fieldOf);
}

/** One element as a row: its stored id, its named facts and its anchors. */
function rowOf(page: Page, element: PageElement): HomeRow {
  return {
    id: recordIdOf(page, element),
    fields: fieldsIn(page, element),
    links: page.links(element).map((anchor) => ({
      text: visibleText(anchor),
      href: anchor.href ?? "",
      action: attrOf(anchor, "data-action"),
    })),
    outer: element.outer,
  };
}

/** The rows of one scope, in document order, each read by its own hooks. */
function rowsIn(page: Page, scope: PageElement | undefined): HomeRow[] {
  const scopePool = scope === undefined ? page.elements : page.descendants(scope);
  return scopePool.filter((element) => isRow(page, element)).map((element) => rowOf(page, element));
}

/** One field of a row by name, or a field with empty values when absent. */
export function homeField(row: HomeRow, name: string): HomeField {
  const found = row.fields.find((field) => field.name === name);
  return (
    found ?? {
      name,
      text: "",
      datetime: "",
      href: "",
      element: undefined as unknown as PageElement,
    }
  );
}

/** The words one named field prints, or "" when the row does not carry it. */
export function homeText(row: HomeRow, name: string): string {
  return homeField(row, name).text;
}

/** The `data-tone` of the badge a named field shows, or "" when it has none. */
export function homeTone(row: HomeRow, name: string): string {
  return attrOf(homeField(row, name).element, "data-tone");
}

/** The event kind a feed row's own tile names, or "" when it carries none. */
export function homeKind(row: HomeRow): string {
  return attrOf(homeField(row, "icon").element, "data-kind");
}

/** The glyph an event's own tile draws, or "" when it draws none. */
export function homeIcon(row: HomeRow): string {
  return attrOf(homeField(row, "icon").element, "data-icon");
}

/** The day a row prints in its date field, or "" when it prints none. */
export function homeDay(row: HomeRow, name = "date"): string {
  return homeField(row, name).datetime;
}

/** The element a tile or band marked as its calendar range, and the dates inside it. */
function markedRange(page: Page, scope: PageElement): { element: PageElement | undefined; times: readonly PageElement[] } {
  const element = page.descendants(scope).find((child) => attrOf(child, "data-field") === "range");
  return {
    element,
    times: page.descendants(element).filter((child) => child.tag === "time"),
  };
}

/**
 * Read one rendered Home page: its summary cards, its agenda groups and their
 * rows, its companion panels, the activity feed's initial rows and disclosed
 * rows kept apart, and each record's own facts.
 */
export function readHome(html: string): Home {
  const page = new Page(html);
  const cards: HomeCard[] = page.withAttr("data-card").map((element) => {
    const printed = Number(visibleText(page.first(element, "data-count")));
    return {
      card: attrOf(element, "data-card"),
      count: Number.isFinite(printed) ? printed : 0,
      href: element.tag === "a" ? element.href ?? "" : "",
      target: element.tag === "a" ? fragmentOf(element.href) : "",
      label: visibleText(page.first(element, "data-field")),
      hint: visibleText(
        page.descendants(element).find((child) => attrOf(child, "data-field") === "hint"),
      ),
      rangeDays: markedRange(page, element).times.map((child) => attrOf(child, "datetime")),
      rangeText: visibleText(markedRange(page, element).element),
      outer: element.outer,
    };
  });

  const groups: HomeGroup[] = page.withAttr("data-group-id").map((element) => {
    // The group's heading is located once: its own visible words, and the tone
    // of the decorative indicator drawn inside that same heading. A row's badge
    // can never supply the heading's tone, and a heading with no mark reads "".
    const heading = page.descendants(element).find((child) => child.tag === "h2");
    const indicator = page
      .descendants(heading)
      .find((child) => child.tag === "i" && attrOf(child, "aria-hidden") === "true");
    return {
      id: attrOf(element, "data-group-id"),
      heading: visibleText(heading),
      indicatorTone: attrOf(indicator, "data-tone"),
      rows: rowsIn(page, element),
      range: [
        ...page.descendants(
          page.descendants(element).find((child) => attrOf(child, "data-field") === "range"),
        ),
      ]
        .filter((child) => child.tag === "time")
        .map((child) => attrOf(child, "datetime")),
      outer: element.outer,
    };
  });

  const panels: HomePanel[] = page.withAttr("data-panel").map((element) => ({
    panel: attrOf(element, "data-panel"),
    heading: visibleText(page.descendants(element).find((child) => child.tag === "h2")),
    rows: rowsIn(page, element),
    disclosures: page
      .within(element, "data-disclosure")
      .map((detail) => readDisclosure(page, detail))
      .filter((one) => one !== undefined)
      .map((one) => ({
        summary: one.summary,
        open: one.open,
        rows: one.rows.map((row) => rowOf(page, row)),
      })),
    outer: element.outer,
  }));

  const engagements = panels.find((panel) => panel.panel === "engagements");
  const feedElement = page.having("data-panel", "activity")[0];
  const activityRows = rowsIn(page, page.having("data-list", "initial")[0]);
  const disclosureElement = page.having("data-disclosure", "earlier")[0];
  const disclosure = readDisclosure(page, disclosureElement);
  void feedElement;

  return {
    page,
    cards,
    groups,
    groupOrder: page.elements
      .filter((element) => attrOf(element, "data-group-id") !== "" || attrOf(element, "data-panel") !== "")
      .map((element) => attrOf(element, "data-group-id") !== "" ? attrOf(element, "data-group-id") : element.id ?? ""),
    agendaRows: groups.flatMap((group) => group.rows),
    panels,
    activityRows,
    earlierActivityRows: disclosureElement === undefined ? [] : rowsIn(page, disclosureElement),
    earlierSummary: disclosure?.summary ?? "",
    earlierOpen: disclosure?.open ?? false,
    engagementRows: engagements?.rows ?? [],
  };
}

/** One agenda group by its selector title, or `undefined` when not drawn. */
export function homeGroupOf(home: Home, title: string): HomeGroup | undefined {
  const id = homeGroupId(title);
  return home.groups.find((group) => group.id === id);
}

/** The semantic tone a group's heading indicator carries, or "" for none. */
export function homeIndicatorTone(home: Home, title: string): string {
  return homeGroupOf(home, title)?.indicatorTone ?? "";
}

/** One agenda group's rows by selector title; no group draws no rows. */
export function homeRowsOf(home: Home, title: string): readonly HomeRow[] {
  return homeGroupOf(home, title)?.rows ?? [];
}

/** The stored ids one group shows, in order. */
export function homeIdsOf(home: Home, title: string): readonly string[] {
  return homeRowsOf(home, title).map((row) => row.id);
}

/** A group's printed day range: its endpoints' days and the words it shows. */
export function homeRange(
  home: Home,
  title: string,
): { readonly days: readonly string[]; readonly text: string } {
  const group = homeGroupOf(home, title);
  const element =
    group === undefined
      ? undefined
      : home.page
          .descendants(home.page.withAttr("data-group-id").find((one) => attrOf(one, "data-group-id") === group.id))
          .find((child) => attrOf(child, "data-field") === "range");
  return {
    days: group?.range ?? [],
    text: visibleText(element),
  };
}

/** Every fact name a row carries, in document order. */
export function homeFieldNames(row: HomeRow): readonly string[] {
  return row.fields.map((field) => field.name);
}

/** The facts a row prints under one name, in document order. */
export function homeFields(row: HomeRow, name: string): readonly HomeField[] {
  return row.fields.filter((field) => field.name === name);
}

/**
 * Follow a card's own destination inside the same document: the element the
 * fragment names, so a test can check that a nonzero tile lands on displayed
 * content rather than merely on a plausible-looking href.
 */
export function cardTargetElement(home: Home, card: HomeCard): PageElement | undefined {
  return card.target === "" ? undefined : home.page.byId(card.target);
}

/**
 * Whether the element a card lands on is, or contains, the displayed row of
 * that record: a tile may name the group it leads or one row inside a group.
 */
export function cardLandsOn(home: Home, card: HomeCard, recordId: string): boolean {
  const target = cardTargetElement(home, card);
  if (target === undefined) return false;
  if (!displaysContent(home.page, target)) return false;
  if (target.id === `home-row-${recordId}` || target.id === `row-${recordId}`) return true;
  const scope = [target, ...home.page.descendants(target)];
  const inside = scope.filter((element) => isRow(home.page, element));
  if (inside.some((element) => recordIdOf(home.page, element) === recordId)) return true;
  const row = [target, ...target.ancestors].find((element) => isRow(home.page, element));
  return row !== undefined && recordIdOf(home.page, row) === recordId;
}

/** True when an element is one of the page's own record rows. */
function isRow(_page: Page, element: PageElement): boolean {
  return element.attrs.some((entry) => entry.name === "data-row");
}

/** One Home card by its own key, or `undefined` when the page draws none. */
export function homeCard(home: Home, card: string): HomeCard | undefined {
  return home.cards.find((one) => one.card === card);
}

/** The printed counts of the three summary cards, in Overdue, Due, Waiting order. */
export function homeCounts(home: Home): number[] {
  return home.cards.map((card) => card.count);
}

/**
 * One Home section's raw markup, by selector title: its own element start tag
 * through its end tag, or the empty string when the page leaves it out. It is
 * kept for the escaping and injection checks that must read the bytes the page
 * actually emitted; every behavioural assertion reads `readHome` instead.
 */
export function homeGroup(document: string, title: string): string {
  const page = new Page(document);
  const id = homeGroupId(title);
  const element =
    page.withAttr("data-group-id").find((one) => attrOf(one, "data-group-id") === id) ?? page.byId(id);
  return element?.outer ?? "";
}

/** Every agenda group's fragment id, in the order the page draws them. */
export function homeGroupOrder(document: string): readonly string[] {
  return readHome(document).groupOrder;
}

/** The stylesheets a served page applies, in cascade order. */
export function homeStylesheet(document: string): string {
  return cascadeStyle(document);
}

/** The tolerance, in CSS pixels, for a rendered child to match a used track's own edge. */
const TRACK_EDGE_EPSILON = 2.5;

/** One width and theme a test measures the served Home page at. */
export type HomeViewport = PageOptions;

/** How one summary tile is actually laid out at a width and theme, as Chromium rendered it. */
export interface HomeTileLayout {
  /** The card's own key, such as `overdue`. */
  readonly card: string;
  /** True when the tile carries no destination, so it is never a link. */
  readonly inert: boolean;
  /** The number of tracks the tile's own internal grid uses on this viewport. */
  readonly tracks: number;
  /** True when the tile is laid out as a grid rather than a stack. */
  readonly gridded: boolean;
  /** True when the printed count is actually painted: a real box, visible rendering and live ink. */
  readonly countVisible: boolean;
  /** True when the printed count sits at the tile's own content-end edge and is actually visible. */
  readonly countAlignedEnd: boolean;
  /** The resolved `justify-self` of the printed count. */
  readonly countJustify: string;
  /** The resolved `text-align` of the printed count. */
  readonly countAlign: string;
  /** True when the label shares the count's line and the hint takes a lower one. */
  readonly labelBesideCount: boolean;
  /** True when the hint is drawn on its own lower line, under the label. */
  readonly hintBelow: boolean;
  /** True when the decorative contour artwork is drawn with painted SVG paths. */
  readonly artVisible: boolean;
  /** The resolved surface colour the tile paints. */
  readonly surface: string;
  /** The resolved colour of the printed count. */
  readonly countInk: string;
  /** The visible hint text, when the hint is visible. */
  readonly hint: string;
  /** True when the visible hint is shown to the reader. */
  readonly hintVisible: boolean;
  /** True when both endpoints and their separator are visible inside the tile. */
  readonly rangeComplete: boolean;
  /** True when each endpoint's own words stay together on one visible line. */
  readonly rangeEndpointsWhole: boolean;
  /** The exact ISO days the tile's marked range names, in order. */
  readonly rangeDays: readonly string[];
  /** The words that marked range shows, e.g. `22 Dec 2026 – 29 Dec 2026`. */
  readonly rangeWords: string;
  /** How many tracks of the summary strip this tile occupies, `1` for a plain tile. */
  readonly spannedTracks: number;
  /** The tile's own rendered rectangle. */
  readonly box: Box;
}

/** How the summary strip itself lays out at a width and theme. */
export interface HomeSummaryLayout {
  /** The number of tracks the strip actually uses, so three tiles can share one row. */
  readonly tracks: number;
  /** The strip's used track widths in order, in CSS pixels. */
  readonly trackWidths: readonly number[];
  /** Each tile, in Overdue, Due and Waiting order. */
  readonly tiles: readonly HomeTileLayout[];
  /** True when the tiles sit on one row, in track order, none wrapped. */
  readonly oneRow: boolean;
  /** True when every tile keeps its own column on that row. */
  readonly oneTrackEach: boolean;
}

/** One divider edge of a Home panel: whether it reaches both panel edges. */
export interface HomeEdgeRule {
  /** True when a solid rule is drawn on the element's own edge. */
  readonly drawn: boolean;
  /** The rendered edge width in CSS pixel units. */
  readonly width: number;
  /** True when the edge spans the panel rather than an inset body. */
  readonly fullWidth: boolean;
}

/** The agenda's own frame at a width and theme: header, body inset and footer. */
export interface HomeAgendaLayout {
  /** True when the panel itself keeps no inline padding, so its bars span it. */
  readonly panelEdgeToEdge: boolean;
  /** The header bar's bottom rule. */
  readonly headerRule: HomeEdgeRule;
  /** The footer bar's top rule. */
  readonly footerRule: HomeEdgeRule;
  /** The measured inline inset of the body on each side of the panel's inner edge. */
  readonly bodyInset: { readonly start: number; readonly end: number };
  /** True when the body holds a visible inline inset on both sides inside the bars. */
  readonly bodyInsetInside: boolean;
  /** The visible words of the empty-state sentence, or "" when the agenda carries none. */
  readonly emptySentence: string;
  /** True when that sentence is actually visible to the reader. */
  readonly emptyVisible: boolean;
  /** True when the sentence lies between the two bars, on its own visible line. */
  readonly sentenceBetweenBars: boolean;
  /** True when the sentence precedes the creation actions in the page's order. */
  readonly sentenceBeforeActions: boolean;
}

/** How the Home grid itself lays out at a width and theme. */
export interface HomeGridLayout {
  /** The number of content tracks the grid actually uses. */
  readonly tracks: number;
  /** The grid's used track widths in order, in CSS pixels. */
  readonly trackWidths: readonly number[];
  /** Each child panel's key (`agenda`, `activity`, `engagements`), in order. */
  readonly panels: readonly string[];
  /** Each child's own rendered column, 1-based, from its measured position. */
  readonly columns: readonly number[];
  /** Each child's rendered rectangle, in the same order. */
  readonly boxes: readonly Box[];
  /** The number of rows the children occupy. */
  readonly rows: number;
  /** True when aligned tops, horizontal separation and distinct widths place each panel in its own column. */
  readonly sideBySide: boolean;
}

/** One colour's alpha, with a missing paint and `none` counting as nothing painted. */
function paintedAlpha(value: string): number {
  const text = value.trim().toLowerCase();
  if (text === "" || text === "none") return 0;
  return computedColorAlpha(text);
}

/**
 * How one element actually paints: its own computed visibility and display,
 * and the opacity it really carries, multiplied down from every ancestor so a
 * transparent parent hides its children too.
 */
async function paintState(
  locator: Locator,
): Promise<{ readonly visibility: string; readonly display: string; readonly opacity: number }> {
  return await locator.evaluate((element) => {
    let opacity = 1;
    for (let current: Element | null = element; current !== null; current = current.parentElement) {
      opacity *= Number(getComputedStyle(current).opacity);
    }
    const own = getComputedStyle(element);
    return { visibility: own.visibility, display: own.display, opacity };
  });
}

/** True when an element's paint state lets the reader actually see it. */
function paintsState(state: { readonly visibility: string; readonly display: string; readonly opacity: number }): boolean {
  return state.display !== "none" && state.visibility === "visible" && state.opacity > 0;
}

/** True when a rendered box has real width and height, so its element paints. */
function positiveBox(box: Box, what: string): Box {
  assert.ok(
    box.width > LAYOUT_EPSILON && box.height > LAYOUT_EPSILON,
    `${what}: the element is rendered with a positive box, got ${box.width}x${box.height}`,
  );
  return box;
}

/** One element's own inner padding on a side, read from its computed style. */
async function paddingOf(locator: Locator, what: string): Promise<{ readonly start: number; readonly end: number }> {
  const values = await computedStyle(locator, ["padding-left", "padding-right"]);
  return {
    start: computedPixel(values["padding-left"] ?? "", `${what} padding-left`),
    end: computedPixel(values["padding-right"] ?? "", `${what} padding-right`),
  };
}

/** The agenda section the summary and companion measurements locate on the page. */
export function homeAgendaOf(view: BrowserPage): Locator {
  return view.locator("main section.agenda");
}

/** One summary tile by the key the page marked on it. */
export function homeTileOf(view: BrowserPage, card: string): Locator {
  return view.locator(`main [data-card="${card}"]`);
}

/** Read one summary tile as Chromium laid it out, with each fact checked against what it shows. */
async function tileLayout(view: BrowserPage, card: string): Promise<HomeTileLayout> {
  const what = `the ${card} summary tile`;
  const tile = homeTileOf(view, card);
  const box = positiveBox(await renderedBox(tile, what), what);
  const tag = await tile.evaluate((element) => element.tagName.toLowerCase());
  const inert = tag !== "a";
  const href = await tile.evaluate((element) => (element instanceof HTMLAnchorElement ? element.getAttribute("href") ?? "" : ""));
  assert.equal(
    inert,
    href === "",
    `${what}: an inert zero tile carries no destination and a live tile carries one, got ${JSON.stringify(href)}`,
  );
  const own = await computedStyle(tile, [
    "display",
    "grid-template-columns",
    "background-color",
    "padding-left",
    "padding-right",
    "border-left-width",
    "border-right-width",
  ]);
  const tracks = usedTracks(own["grid-template-columns"] ?? "none", `${what} grid columns`);
  const contentStart = box.left + computedPixel(own["padding-left"] ?? "", `${what} padding-left`) +
    computedPixel(own["border-left-width"] ?? "", `${what} border-left-width`);
  const contentEnd = box.right - computedPixel(own["padding-right"] ?? "", `${what} padding-right`) -
    computedPixel(own["border-right-width"] ?? "", `${what} border-right-width`);

  const label = tile.locator('[data-field="label"]');
  const count = tile.locator("[data-count]");
  const hint = tile.locator('[data-field="hint"]');
  const contour = tile.locator("svg.contour");
  const range = tile.locator('[data-field="range"]');
  const labelBox = positiveBox(await renderedBox(label, `${what} label`), `${what} label`);
  const countBox = positiveBox(await renderedBox(count, `${what} count`), `${what} count`);
  const hintBox = positiveBox(await renderedBox(hint, `${what} hint`), `${what} hint`);
  const countCss = await computedStyle(count, ["color", "justify-self", "text-align"]);
  const countPaint = await paintState(count);
  const labelText = (await label.innerText()).trim();
  // The count's text is read trimmed from its content, so a hidden zero keeps
  // its own numeric diagnostic rather than reading as an empty string.
  const countText = ((await count.textContent()) ?? "").trim();
  const hintText = (await hint.innerText()).trim();
  const hintVisible = await hint.isVisible();
  assert.ok(labelText !== "", `${what}: its label is readable`);
  assert.match(countText, /^\d+$/, `${what}: its printed count is a number, got ${JSON.stringify(countText)}`);
  assert.ok(hintText !== "", `${what}: its hint is readable`);
  assert.ok(hintVisible, `${what}: its hint is visible to the reader`);

  // A numeric count the reader cannot see is no count at all: the box it
  // occupies has to be drawn, its own visibility and effective opacity live,
  // and its text ink non-transparent.
  const countVisible = paintsState(countPaint) && paintedAlpha(countCss["color"] ?? "") > 0;
  const countAlignedEnd = countVisible && Math.abs(countBox.right - contentEnd) <= 1.5 &&
    countBox.left >= contentStart - LAYOUT_EPSILON;
  const labelBesideCount = labelBox.bottom > countBox.top + LAYOUT_EPSILON &&
    labelBox.top < countBox.bottom - LAYOUT_EPSILON;
  const hintBelow = hintBox.top >= labelBox.bottom - LAYOUT_EPSILON ||
    hintBox.top >= countBox.bottom - LAYOUT_EPSILON;

  const art = (await contour.count()) === 1 ? await contour.evaluate((svg) => {
    const style = getComputedStyle(svg);
    const box = svg.getBoundingClientRect();
    const paths = Array.from(svg.querySelectorAll("path"));
    return {
      display: style.display,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      width: box.width,
      height: box.height,
      paths: paths.length,
      readings: paths.map((path) => {
        const own = getComputedStyle(path);
        return {
          stroke: own.stroke,
          strokeOpacity: Number(own.strokeOpacity),
          display: own.display,
          visibility: own.visibility,
          opacity: Number(own.opacity),
        };
      }),
    };
  }) : { display: "none", visibility: "hidden", opacity: 0, width: 0, height: 0, paths: 0, readings: [] };
  // Every contour path has to be painted: nothing missing, no `none` along the
  // stroke chain, a real visible paint, a live stroke opacity and non-transparent
  // ink. A positive fractional alpha stays eligible.
  const paintedPaths = art.readings.filter((path) =>
    path.display !== "none" && path.visibility === "visible" && path.opacity > 0 &&
    path.strokeOpacity > 0 && paintedAlpha(path.stroke) > 0,
  ).length;
  const artVisible = art.display !== "none" && art.visibility === "visible" && art.opacity > 0 &&
    art.width > LAYOUT_EPSILON && art.height > LAYOUT_EPSILON &&
    art.paths > 0 && paintedPaths === art.paths;

  const hasRange = (await range.count()) === 1;
  const rangeWords = hasRange ? (await range.innerText()).replace(/\s+/g, " ").trim() : "";
  const rangeWordsInTile = hasRange ? (await hint.innerText()).includes(rangeWords) : false;
  const rangeDays = hasRange
    ? await range.locator("time").evaluateAll((elements) => elements.map((one) => one.getAttribute("datetime") ?? ""))
    : [];
  // Each endpoint is its own semantic date: its own words must be laid out
  // inside the hint, unbroken on one visible line, with a visible separator
  // between them. Wrapping between the endpoints is allowed on a phone.
  const endpointGeometry = hasRange
    ? await range.evaluate((element) => {
        const times = Array.from(element.querySelectorAll("time"));
        const lineCounts = times.map((time) => {
          const text = time.textContent ?? "";
          const walker = document.createTreeWalker(time, NodeFilter.SHOW_TEXT);
          const lines = new Set<string>();
          for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            if ((node.textContent ?? "").trim() === "") continue;
            const span = document.createRange();
            span.selectNodeContents(node);
            for (const rect of Array.from(span.getClientRects())) {
              if (rect.width <= 0 || rect.height <= 0) continue;
              lines.add(`${Math.round(rect.top)}:${Math.round(rect.bottom)}`);
            }
          }
          return { text: text.trim(), lines: lines.size, words: text.replace(/\s+/g, " ").trim() };
        });
        // The separator is its own text node: it has to be painted with a
        // positive rectangle that sits inside the tile, not merely present in
        // the text content. Wrapping between the two dates stays allowed.
        const separator = (() => {
          const tile = element.closest("[data-card]");
          const tileBox = tile === null ? null : tile.getBoundingClientRect();
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            const value = node.textContent ?? "";
            const at = value.indexOf("\u2013");
            if (at < 0) continue;
            const span = document.createRange();
            span.setStart(node, at);
            span.setEnd(node, at + 1);
            const rects = Array.from(span.getClientRects()).filter(
              (rect) => rect.width > 0 && rect.height > 0,
            );
            if (rects.length === 0) continue;
            const inside = tileBox !== null && rects.every((rect) =>
              rect.left >= tileBox.left - 0.5 && rect.right <= tileBox.right + 0.5 &&
              rect.top >= tileBox.top - 0.5 && rect.bottom <= tileBox.bottom + 0.5,
            );
            return { shown: true, inside };
          }
          return { shown: false, inside: false };
        })();
        const dashShown = separator.shown && separator.inside;
        const endpointsShown = lineCounts.every((one) => one.lines >= 1 && one.words !== "");
        return { lineCounts, dashShown, endpointsShown };
      })
    : { lineCounts: [] as { text: string; lines: number; words: string }[], dashShown: false, endpointsShown: false };
  const rangeComplete = hasRange && rangeWordsInTile && endpointGeometry.dashShown &&
    endpointGeometry.endpointsShown && endpointGeometry.lineCounts.length === 2;
  const rangeEndpointsWhole = rangeComplete && endpointGeometry.lineCounts.every((one) => one.lines === 1);

  return {
    card,
    inert,
    tracks: tracks.length,
    gridded: (own["display"] ?? "") === "grid",
    countVisible,
    countAlignedEnd,
    countJustify: countCss["justify-self"] ?? "auto",
    countAlign: countCss["text-align"] ?? "start",
    labelBesideCount,
    hintBelow,
    artVisible,
    surface: own["background-color"] ?? "",
    countInk: countCss["color"] ?? "",
    hint: hintText,
    hintVisible,
    rangeComplete,
    rangeEndpointsWhole,
    rangeDays,
    rangeWords,
    spannedTracks: 1,
    box,
  };
}

/** The used column gap of a grid, in CSS pixels. */
async function gridGap(locator: Locator, what: string): Promise<number> {
  const own = await computedStyle(locator, ["column-gap"]);
  return computedPixel(own["column-gap"] ?? "0px", `${what} column-gap`);
}

/** The used track widths of an element's grid, read from its computed style. */
async function gridTracks(locator: Locator, what: string): Promise<readonly number[]> {
  const own = await computedStyle(locator, ["grid-template-columns"]);
  return usedTracks(own["grid-template-columns"] ?? "none", `${what} grid columns`);
}

/**
 * Measure Home's summary strip at one width and theme, in the served page:
 * the strip's used tracks, each tile's rendered rectangle, its internal
 * tracks, its count alignment against its own content edge, the label and hint
 * positions, its painted contour artwork, its surface and count ink, and the
 * weekly range measured with range rectangles so both dates and the dash have
 * to occupy one visible line.
 */
export async function homeLayout(view: BrowserPage, viewport: HomeViewport): Promise<HomeSummaryLayout> {
  void viewport;
  const strip = view.locator("main .stats");
  const stripBox = positiveBox(await renderedBox(strip, "the summary strip"), "the summary strip");
  const tracks = await gridTracks(strip, "the summary strip");
  assert.ok(tracks.length >= 1, "the summary strip uses at least one track");
  const gap = await gridGap(strip, "the summary strip");
  const boundaries: number[] = [];
  let cursor = stripBox.left;
  for (const width of tracks) {
    boundaries.push(cursor);
    cursor += width + gap;
  }
  const picked = strip.locator("[data-card]");
  const cards = await picked.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-card") ?? ""),
  );
  assert.deepEqual(cards, ["overdue", "due", "waiting"], "the strip draws its three tiles in order");
  const tiles: HomeTileLayout[] = [];
  for (const card of cards) {
    const tile = await tileLayout(view, card);
    const spanned = countTracks(tile.box, boundaries, tracks);
    assert.ok(
      spanned >= 1,
      `${card}: the tile occupies at least one complete summary track, got ${spanned}`,
    );
    tiles.push({ ...tile, spannedTracks: spanned });
  }
  const tops = tiles.map((tile) => tile.box.top);
  const oneRow = tiles.every((tile) => Math.abs(tile.box.top - tops[0]!) <= LAYOUT_EPSILON);
  const oneTrackEach = tiles.every((tile) => tile.spannedTracks === 1) &&
    new Set(tiles.map((tile) => Math.round(tile.box.left))).size === tiles.length;
  return { tracks: tracks.length, trackWidths: tracks, tiles, oneRow, oneTrackEach };
}

/** How many used tracks a rendered box covers, counted from its measured edges. */
function countTracks(box: Box, boundaries: readonly number[], widths: readonly number[]): number {
  let covered = 0;
  for (const [index, edge] of boundaries.entries()) {
    const end = edge + widths[index]!;
    if (box.left <= edge + LAYOUT_EPSILON && box.right >= end - LAYOUT_EPSILON) covered += 1;
  }
  return covered;
}

/** One edge rule read from the browser's own computed style and rendered box. */
async function edgeRule(
  bar: Locator,
  innerEdges: { readonly start: number; readonly end: number },
  side: "top" | "bottom",
  what: string,
): Promise<HomeEdgeRule> {
  const barBox = positiveBox(await renderedBox(bar, what), what);
  const values = await computedStyle(bar, [
    `border-${side}-width`,
    `border-${side}-style`,
    `border-${side}-color`,
    "margin-left",
    "margin-right",
  ]);
  const width = computedPixel(values[`border-${side}-width`] ?? "", `${what} border-${side}-width`);
  const drawn =
    values[`border-${side}-style`] === "solid" &&
    width > 0 &&
    (values[`border-${side}-color`] ?? "") !== "transparent" && (values[`border-${side}-color`] ?? "") !== "rgba(0, 0, 0, 0)";
  assert.equal(drawn, width > 0 && values[`border-${side}-style`] === "solid", `${what}: a drawn rule is solid`);
  const fullWidth = Math.abs(barBox.left - innerEdges.start) <= 1.5 &&
    Math.abs(barBox.right - innerEdges.end) <= 1.5 &&
    computedPixel(values["margin-left"] ?? "", `${what} margin-left`) === 0 &&
    computedPixel(values["margin-right"] ?? "", `${what} margin-right`) === 0;
  return { drawn, width, fullWidth };
}

/**
 * Measure the agenda panel's own frame in Chromium: the panel keeps no inline
 * padding, its header draws a bottom rule and its footer a top rule across the
 * whole panel, the body holds a real measured inset on both sides inside the
 * bars, and — when it carries the empty-state sentence — that sentence sits
 * visibly between the bars and before the creation actions.
 */
export async function homeAgendaLayout(view: BrowserPage): Promise<HomeAgendaLayout> {
  const panel = homeAgendaOf(view);
  const panelBox = positiveBox(await renderedBox(panel, "the agenda panel"), "the agenda panel");
  const panelPadding = await paddingOf(panel, "the agenda panel");
  const panelEdgeToEdge = panelPadding.start === 0 && panelPadding.end === 0;
  const borderLeft = computedPixel((await computedStyle(panel, ["border-left-width"]))["border-left-width"] ?? "", "agenda border-left");
  const borderRight = computedPixel((await computedStyle(panel, ["border-right-width"]))["border-right-width"] ?? "", "agenda border-right");
  const innerStart = panelBox.left + borderLeft;
  const innerEnd = panelBox.right - borderRight;

  const header = panel.locator("> .panelhead");
  const footer = panel.locator('[data-actions="agenda"]');
  const inner = { start: innerStart, end: innerEnd };
  const headerRule = await edgeRule(header, inner, "bottom", "the agenda header bar");
  const footerRule = await edgeRule(footer, inner, "top", "the agenda actions bar");
  assert.equal(headerRule.drawn, true, "the agenda header draws its own bottom rule");
  assert.equal(headerRule.width, 1, "the agenda header's rule is one pixel wide");
  assert.equal(headerRule.fullWidth, true, "the agenda header's rule spans the panel");
  assert.equal(footerRule.drawn, true, "the agenda actions bar draws its own top rule");
  assert.equal(footerRule.width, 1, "the agenda actions bar's rule is one pixel wide");
  assert.equal(footerRule.fullWidth, true, "the agenda actions bar's rule spans the panel");

  // The body's own contents, or the visible empty sentence, hold the inset.
  const groups = panel.locator("> [data-group-id]");
  const groupCount = await groups.count();
  let insetStart = 0;
  let insetEnd = 0;
  if (groupCount > 0) {
    const firstGroup = groups.first();
    const head = firstGroup.locator("> .grouphead");
    const headBox = positiveBox(await renderedBox(head, "the first agenda group's heading"), "the first agenda group's heading");
    const headPadding = await paddingOf(head, "the first agenda group's heading");
    insetStart = headBox.left - innerStart + headPadding.start;
    insetEnd = innerEnd - headBox.right + headPadding.end;
    assert.ok(headPadding.start > 0 && headPadding.end > 0, "the first group heading holds its own inline padding");
    const row = firstGroup.locator("li[data-row]").first();
    const rowCount = await firstGroup.locator("li[data-row]").count();
    if (rowCount > 0) {
      const rowBox = positiveBox(await renderedBox(row, "the first agenda row"), "the first agenda row");
      const rowPadding = await paddingOf(row, "the first agenda row");
      const title = row.locator('[data-field="title"]');
      const titleBox = positiveBox(await renderedBox(title, "the first agenda row's title"), "the first agenda row's title");
      const bodySpan = await row.evaluate((element) => getComputedStyle(element).alignItems);
      assert.equal(bodySpan, "stretch", "the agenda row stretches its own lines to the available width");
      assert.ok(titleBox.left - rowBox.left >= 0 - LAYOUT_EPSILON, "the row's title lies inside the row");
      assert.ok(rowBox.left + rowPadding.start <= titleBox.left + LAYOUT_EPSILON,
        "the row's own inline padding sits inside the row's box");
      assert.ok(rowBox.height > LAYOUT_EPSILON, "the agenda row is rendered");
    }
  } else {
    const empty = panel.locator("> .home-empty");
    assert.equal(await empty.count(), 1, "an empty agenda draws its one empty-state sentence");
    const emptyBox = positiveBox(await renderedBox(empty, "the agenda's empty sentence"), "the agenda's empty sentence");
    const emptyPadding = await paddingOf(empty, "the agenda's empty sentence");
    insetStart = emptyBox.left - innerStart + emptyPadding.start;
    insetEnd = innerEnd - emptyBox.right + emptyPadding.end;
    assert.ok(emptyPadding.start > 0 && emptyPadding.end > 0, "the empty sentence holds its own inline padding inside the bars");
  }
  const bodyInset = { start: insetStart, end: insetEnd };
  const bodyInsetInside = insetStart > 0 && insetEnd > 0 &&
    insetStart <= innerEnd - innerStart && insetEnd <= innerEnd - innerStart;

  const emptyLocator = panel.locator("> .home-empty");
  const emptyCount = await emptyLocator.count();
  assert.ok(emptyCount <= 1, "the agenda states its empty sentence at most once");
  let emptySentence = "";
  let emptyVisible = false;
  let sentenceBetweenBars = true;
  let sentenceBeforeActions = true;
  if (emptyCount === 1) {
    emptySentence = (await emptyLocator.innerText()).trim();
    assert.ok(emptySentence !== "", "the agenda's empty sentence carries visible words");
    assert.equal(await emptyLocator.isVisible(), true, "the agenda's empty sentence is visible");
    emptyVisible = true;
    const emptyBox = positiveBox(await renderedBox(emptyLocator, "the agenda's empty sentence"), "the agenda's empty sentence");
    const headerBox = await renderedBox(header, "the agenda header bar");
    const footerBox = await renderedBox(footer, "the agenda actions bar");
    sentenceBetweenBars = emptyBox.top >= headerBox.bottom - LAYOUT_EPSILON &&
      emptyBox.bottom <= footerBox.top + LAYOUT_EPSILON;
    assert.ok(sentenceBetweenBars, "the empty sentence lies between the agenda's two bars");
    const order = await panel.evaluate((section) => {
      const children = Array.from(section.children);
      const emptyAt = children.findIndex((child) => child.classList.contains("home-empty"));
      const actionsAt = children.findIndex((child) => child.getAttribute("data-actions") === "agenda");
      const firstAction = section.querySelector("[data-actions] a, [data-actions] summary");
      if (emptyAt < 0 || actionsAt < 0 || firstAction === null) return -1;
      return emptyAt < actionsAt ? 1 : 0;
    });
    assert.equal(order >= 0, true, "the agenda draws its empty sentence and its creation actions");
    sentenceBeforeActions = order === 1;
    assert.ok(sentenceBeforeActions, "the empty sentence precedes the agenda's creation actions");
  }
  return {
    panelEdgeToEdge,
    headerRule,
    footerRule,
    bodyInset,
    bodyInsetInside,
    emptySentence,
    emptyVisible,
    sentenceBetweenBars,
    sentenceBeforeActions,
  };
}

/** Candidate locators for one grid child, keyed by the panel it carries. */
function panelLocatorOf(view: BrowserPage, key: string): Locator {
  return key === "agenda"
    ? homeAgendaOf(view)
    : view.locator(`main .home-grid [data-panel="${key}"]`);
}

/**
 * Measure the Home grid at one width and theme in the served page: the tracks
 * it actually uses, and the rendered rectangles of the agenda and of each
 * populated companion panel. Placement is read from aligned tops, horizontal
 * separation and measured widths, so a companion beside the wider agenda is
 * told from one wrapped under it.
 */
export async function homeGridLayout(view: BrowserPage, viewport: HomeViewport): Promise<HomeGridLayout> {
  void viewport;
  const grid = view.locator("main .home-grid");
  const gridBox = positiveBox(await renderedBox(grid, "the Home grid"), "the Home grid");
  const tracks = await gridTracks(grid, "the Home grid");
  assert.ok(tracks.length >= 1, "the Home grid uses at least one track");
  const keys = await grid.locator("> div").evaluateAll((children) =>
    children
      .filter((child) => child.tagName.toLowerCase() === "div")
      .map((child) =>
        child.classList.contains("home-work")
          ? "agenda"
          : Array.from(child.querySelectorAll("[data-panel]"))
              .map((panel) => panel.getAttribute("data-panel") ?? "")
              .join("+"),
      ),
  );
  assert.ok(keys.includes("agenda"), "the Home grid holds the agenda panel");
  const gap = await gridGap(grid, "the Home grid");
  const boundaries: number[] = [];
  let cursor = gridBox.left;
  for (const width of tracks) {
    boundaries.push(cursor);
    cursor += width + gap;
  }
  const boxes: Box[] = [];
  for (const key of keys) {
    boxes.push(positiveBox(await renderedBox(panelLocatorOf(view, key), `the ${key} panel`), `the ${key} panel`));
  }
  const columns = boxes.map((box) => {
    const at = boundaries.findIndex((edge, index) =>
      Math.abs(edge - box.left) <= TRACK_EDGE_EPSILON &&
      box.right <= edge + tracks[index]! + TRACK_EDGE_EPSILON,
    );
    if (at >= 0) return at + 1;
    const spanning = boundaries.findIndex((edge, index) => {
      const end = edge + tracks[index]!;
      return box.left <= edge + TRACK_EDGE_EPSILON && box.right >= end - TRACK_EDGE_EPSILON;
    });
    if (spanning >= 0) return spanning + 1;
    throw new Error(`a grid child starts at ${box.left}px, which matches no used track edge (${boundaries.join(", ")})`);
  });
  // Two panels share a row when their rendered rectangles overlap vertically;
  // a panel wrapped onto a later row does not.
  const rows = boxes.reduce((bands: { readonly top: number; readonly bottom: number }[], box) => {
    const shared = bands.some((band) => box.top < band.bottom - LAYOUT_EPSILON && box.bottom > band.top + LAYOUT_EPSILON);
    if (!shared) bands.push({ top: box.top, bottom: box.bottom });
    return bands;
  }, []).length;
  const tops = boxes.map((box) => box.top);
  const alignedTops = tops.every((top) => Math.abs(top - tops[0]!) <= LAYOUT_EPSILON);
  const ordered = boxes.every((box, index) => index === 0 || box.left >= boxes[index - 1]!.right - LAYOUT_EPSILON);
  const distinctColumns = boxes.every((box, index) =>
    index === 0 || Math.abs(box.left - boxes[index - 1]!.left) > LAYOUT_EPSILON,
  );
  const oneRow = boxes.length > 1 ? alignedTops && ordered && distinctColumns && rows === 1 : true;
  // The agenda keeps the wider of the two columns: a companion beside an agenda
  // rendered narrower than itself is not side by side, whatever its wrapper says.
  const widerAgenda = boxes.length > 1 && boxes[0]!.width > boxes[1]!.width + LAYOUT_EPSILON;
  const sideBySide = boxes.length > 1 && oneRow && widerAgenda &&
    columns.every((column, index) => column > 0 && columns.indexOf(column) === index);
  return { tracks: tracks.length, trackWidths: tracks, panels: keys, columns, boxes, rows, sideBySide };
}

/** One creation action Home offers: its visible label and its destination. */
export interface HomeAction {
  readonly text: string;
  readonly href: string;
}

/**
 * The agenda's own creation actions, in the order the footer draws them: the
 * work-item start and then the client-scoped engagement starts, or the client
 * start and its prerequisite sentence when no client is active. Read from the
 * footer's own hook, so a restyle cannot change what a test sees.
 */
export function homeActionsOf(home: Home): readonly HomeAction[] {
  const footer = home.page.having("data-actions", "agenda")[0];
  if (footer === undefined) return [];
  return home.page.links(footer).map((anchor) => ({ text: visibleText(anchor), href: anchor.href ?? "" }));
}

/** The sentence Home states when the agenda has no displayed row, or "". */
export function homeEmptySentence(home: Home): string {
  const footer = home.page.having("data-actions", "agenda")[0];
  const section = footer === undefined ? undefined : footer.ancestors[footer.ancestors.length - 1];
  const empty = section === undefined ? undefined : home.page.descendants(section).find((one) => attrOf(one, "class").split(/\s+/).includes("home-empty"));
  return visibleText(empty);
}
