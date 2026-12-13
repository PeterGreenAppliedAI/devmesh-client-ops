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
import { Page, attrOf, exactText, fragmentOf, readDisclosure, visibleText, type PageElement } from "./page-reader.ts";
import { effectiveCss, frameOf, pxOf } from "./style-rules.ts";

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

/** The one inline stylesheet a served page emits, as a browser applies it. */
export function homeStylesheet(document: string): string {
  return [...document.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1] ?? "").join("\n");
}

/** One width and theme a test measures the served Home page at. */
export interface HomeViewport {
  readonly width: number;
  readonly theme: "light" | "dark";
}

/** How one summary tile actually lays out at a width and theme. */
export interface HomeTileLayout {
  /** The card's own key, such as `overdue`. */
  readonly card: string;
  /** True when the tile carries no destination, so it is never a link. */
  readonly inert: boolean;
  /** The number of tracks the tile's own internal grid declares. */
  readonly tracks: number;
  /** True when the tile is laid out as a grid rather than a stack. */
  readonly gridded: boolean;
  /** The resolved `justify-self` of the printed count, so `end` means right-aligned. */
  readonly countJustify: string;
  /** The resolved `text-align` of the printed count. */
  readonly countAlign: string;
  /** True when the label shares the count's line and the hint takes a lower one. */
  readonly labelBesideCount: boolean;
  /** True when the hint is drawn on its own lower line, under the label. */
  readonly hintBelow: boolean;
  /** True when the decorative contour artwork is drawn rather than hidden. */
  readonly artVisible: boolean;
  /** The resolved surface colour the tile paints. */
  readonly surface: string;
  /** The resolved colour of the printed count. */
  readonly countInk: string;
  /** The visible hint text. */
  readonly hint: string;
  /** True when the weekly range's words carry no breakable space, so it never splits. */
  readonly rangeUnbroken: boolean;
  /** How many tracks of the summary strip this tile occupies, `1` for a plain tile. */
  readonly spannedTracks: number;
}

/** How the summary strip itself lays out at a width and theme. */
export interface HomeSummaryLayout {
  /** The number of tracks the strip declares, so three tiles can share one row. */
  readonly tracks: number;
  /** The strip's declared track sizes, in order, as the sheet writes them. */
  readonly trackSizes: readonly string[];
  /** Each tile, in Overdue, Due and Waiting order. */
  readonly tiles: readonly HomeTileLayout[];
}

/** One divider edge of a Home panel: whether it reaches both panel edges. */
export interface HomeEdgeRule {
  /** True when the rule is drawn on the element's own edge. */
  readonly drawn: boolean;
  /** The resolved edge width, such as `1px`. */
  readonly width: string;
  /** True when the edge spans the panel rather than an inset body. */
  readonly fullWidth: boolean;
}

/** The agenda's own frame at a width and theme: header, body inset and footer. */
export interface HomeAgendaLayout {
  /** True when the panel itself carries no inline padding, so its bars span it. */
  readonly panelEdgeToEdge: boolean;
  /** The header bar's bottom rule. */
  readonly headerRule: HomeEdgeRule;
  /** The footer bar's top rule. */
  readonly footerRule: HomeEdgeRule;
  /** True when the group contents, not the panel, hold the inline inset. */
  readonly bodyInset: boolean;
}

/** Tracks of one resolved `grid-template-columns` value, split at its top level. */
function tracksOf(value: string | undefined): string[] {
  if (value === undefined || value === "none" || value.trim() === "") return [];
  const tracks: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value.trim()) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (/\s/.test(char) && depth === 0) {
      if (current !== "") tracks.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") tracks.push(current);
  return tracks;
}

/** The relative width one declared track size asks for, in `fr` or px. */
export function trackFraction(value: string): number {
  const fraction = /([\d.]+)fr/.exec(value);
  if (fraction !== null) return Number(fraction[1]);
  if (/px|rem/.test(value)) return pxOf(value);
  return 0;
}

/** How many tracks of its row one element's own grid-column declarations span. */
function spanOf(css: Map<string, string>): number {
  const shorthand = (css.get("grid-column") ?? "").trim();
  if (shorthand !== "") {
    const [start, end] = shorthand.split("/").map((part) => part.trim());
    if (end === undefined || end === "") return 1;
    if (end === "-1") return Number.POSITIVE_INFINITY;
    const from = Number(start);
    const to = Number(end);
    if (Number.isFinite(from) && Number.isFinite(to)) return Math.abs(to - from);
    return 1;
  }
  const from = Number(css.get("grid-column-start"));
  const to = Number(css.get("grid-column-end"));
  if (Number.isFinite(from) && Number.isFinite(to) && css.get("grid-column-end") !== undefined) {
    return Math.abs(to - from);
  }
  return 1;
}

/** The tiles of the summary strip, read as the elements the page emitted. */
function tileElements(home: Home): PageElement[] {
  return home.page.withAttr("data-card");
}

/**
 * Measure Home at one width and theme the way a browser would: the served
 * stylesheet's winning declarations for the elements the page actually emitted,
 * with every token resolved. The outcomes below name what a person sees — tiles
 * on their own rows, a count at the right, artwork still drawn, an unbroken
 * range, dividers that reach the panel edges — rather than any selector text.
 */
export function homeLayout(home: Home, style: string, viewport: HomeViewport): HomeSummaryLayout {
  const css = (element: PageElement | undefined): Map<string, string> =>
    element === undefined ? new Map() : effectiveCss(style, frameOf(element), viewport);
  const strip = css(home.page.elements.find((element) => attrOf(element, "class").split(/\s+/).includes("stats")));
  const tiles = tileElements(home).map((element) => {
    const own = css(element);
    const label = css(home.page.descendants(element).find((child) => attrOf(child, "data-field") === "label"));
    const count = css(home.page.descendants(element).find((child) => attrOf(child, "data-count") !== ""));
    const hint = css(home.page.descendants(element).find((child) => attrOf(child, "data-field") === "hint"));
    const art = css(home.page.descendants(element).find((child) => attrOf(child, "class").split(/\s+/).includes("contour")));
    const hintText = visibleText(home.page.descendants(element).find((child) => attrOf(child, "data-field") === "hint"));
    const rangeElement = home.page.descendants(element).find((child) => attrOf(child, "class").split(/\s+/).includes("stat-range"));
    const rangeText = exactText(rangeElement);
    const countTrack = count.get("grid-column") ?? count.get("grid-column-start") ?? "";
    const labelTrack = label.get("grid-column") ?? label.get("grid-column-start") ?? "";
    return {
      card: attrOf(element, "data-card"),
      inert: element.tag !== "a",
      tracks: tracksOf(own.get("grid-template-columns")).length,
      gridded: (own.get("display") ?? "") === "grid",
      countJustify: count.get("justify-self") ?? "auto",
      countAlign: count.get("text-align") ?? "start",
      labelBesideCount: labelTrack !== "" && countTrack !== "" && labelTrack !== countTrack,
      hintBelow: (hint.get("grid-row") ?? "") !== "" && (hint.get("grid-row") ?? "") !== (label.get("grid-row") ?? ""),
      artVisible: (art.get("display") ?? "") !== "none",
      surface: own.get("background") ?? own.get("background-color") ?? "",
      countInk: count.get("color") ?? "",
      hint: hintText,
      rangeUnbroken:
        rangeText !== "" && !/[ \t\n]/.test(rangeText.replace(/\u00a0/g, "")),
      spannedTracks: spanOf(own),
    };
  });
  const sizes = tracksOf(strip.get("grid-template-columns"));
  return { tracks: sizes.length, trackSizes: sizes, tiles };
}

/** True when a resolved length is zero, however the sheet writes it. */
function zeroLength(value: string | undefined): boolean {
  return value !== undefined && (value === "0" || /^0(?:px|rem|em)?$/.test(value.trim()));
}

/** One edge rule, read from an element's own resolved declarations. */
function edgeRule(css: Map<string, string>, side: "top" | "bottom"): HomeEdgeRule {
  return {
    drawn: (css.get(`border-${side}-style`) ?? "none") === "solid",
    width: css.get(`border-${side}-width`) ?? "0",
    fullWidth: zeroLength(css.get("margin-left")),
  };
}

/**
 * The agenda's own boundaries at a width and theme: the panel keeps no inline
 * padding, its header draws a bottom rule and its footer a top rule across the
 * whole panel, and the group contents carry the inset instead.
 */
export function homeAgendaLayout(home: Home, style: string, viewport: HomeViewport): HomeAgendaLayout {
  const css = (selector: string): Map<string, string> => {
    const element = home.page.elements.find((one) => {
      const classes = attrOf(one, "class").split(/\s+/);
      return selector.split(" ").every((name) => classes.includes(name));
    });
    return element === undefined ? new Map() : effectiveCss(style, frameOf(element), viewport);
  };
  const panel = css("panel agenda");
  const header = css("panelhead");
  const footer = css("home-actions");
  const group = home.page.elements.find((one) => attrOf(one, "data-group-id") !== "");
  const groupHead = group === undefined ? undefined : home.page.descendants(group).find((one) => attrOf(one, "class").split(/\s+/).includes("grouphead"));
  const groupHeadCss = groupHead === undefined ? new Map<string, string>() : effectiveCss(style, frameOf(groupHead), viewport);
  return {
    panelEdgeToEdge: zeroLength(panel.get("padding-left")) && zeroLength(panel.get("padding")),
    headerRule: edgeRule(header, "bottom"),
    footerRule: edgeRule(footer, "top"),
    bodyInset: !zeroLength(groupHeadCss.get("padding-left")),
  };
}

/** How the Home grid itself lays out at a width and theme. */
export interface HomeGridLayout {
  /** The number of content tracks the grid declares. */
  readonly tracks: number;
  /** The grid's declared track sizes, in order. */
  readonly trackSizes: readonly string[];
  /** Each child panel's key (`agenda`, `activity`, `engagements`), in order. */
  readonly panels: readonly string[];
  /** Each child's own placed column, 1-based, auto placement resolved in order. */
  readonly columns: readonly number[];
  /** The number of rows the children occupy. */
  readonly rows: number;
  /** True when every panel sits in its own column of the one row. */
  readonly sideBySide: boolean;
}

/**
 * Read the Home grid as a browser places it: the strip of panels below the tiles
 * declares its columns in the served stylesheet, and its children are placed in
 * order, so a companion panel either keeps its own column beside the agenda or
 * falls onto a later row under it.
 */
export function homeGridLayout(home: Home, style: string, viewport: HomeViewport): HomeGridLayout {
  const grid = home.page.elements.find((one) => attrOf(one, "class").split(/\s+/).includes("home-grid"));
  const css = grid === undefined ? new Map<string, string>() : effectiveCss(style, frameOf(grid), viewport);
  const sizes = tracksOf(css.get("grid-template-columns"));
  const children = grid === undefined ? [] : grid.children.filter((child) => child.tag === "div");
  const keys = children.map((child) => {
    const classes = attrOf(child, "class").split(/\s+/);
    if (classes.includes("home-work")) return "agenda";
    return home.page
      .within(child, "data-panel")
      .map((one) => attrOf(one, "data-panel"))
      .join("+");
  });
  const placed = children.map((child) => {
    const own = effectiveCss(style, frameOf(child), viewport);
    const start = Number(own.get("grid-column-start"));
    return Number.isFinite(start) && start > 0 ? start : 0;
  });
  const columns: number[] = [];
  let cursor = 1;
  for (const start of placed) {
    const column = start > 0 ? start : cursor;
    columns.push(column);
    cursor = column + 1;
    if (sizes.length > 0 && cursor > sizes.length) cursor = 1;
  }
  const rows = new Set(columns.map((column) => Math.floor((column - 1) / Math.max(sizes.length, 1)))).size;
  return {
    tracks: sizes.length,
    trackSizes: sizes,
    panels: keys,
    columns,
    rows,
    sideBySide: children.length > 1 && columns.every((column, index) => columns.indexOf(column) === index) && rows === 1,
  };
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
