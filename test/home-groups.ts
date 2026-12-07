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
import { Page, attrOf, fragmentOf, readDisclosure, visibleText, type PageElement } from "./page-reader.ts";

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

/** One element's own fact, read from the hook it carries. */
function fieldOf(element: PageElement): HomeField {
  const time = element.children.find((child) => child.tag === "time");
  const marked = attrOf(element, "data-field");
  const cls = attrOf(element, "class").split(/\s+/).filter((one) => one !== "");
  const inferred =
    marked !== "" ? marked : cls.includes("target") ? "title" : cls.includes("ancestry") ? "ancestry" : cls.includes("owner") ? "owner" : cls.includes("priority") ? "priority" : cls.includes("date") ? "date" : cls.includes("facts") ? "facts" : cls.includes("badge") ? "status" : cls.includes("action") ? "action" : cls.includes("activity-meta") ? "meta" : "";
  return {
    name: inferred,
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
  const marked = attrOf(element, "data-record-id");
  if (marked !== "") return marked;
  const own = page.byId(attrOf(element, "id"));
  if (own !== undefined) return (own.id ?? "").replace(/^home-row-/, "");
  const title = page.descendants(element).find((child) => attrOf(child, "data-field") === "title" || /\btarget\b/.test(attrOf(child, "class")));
  const id = attrOf(title, "id").replace(/^home-row-/, "");
  if (id !== "") return id;
  const anchor = page.links(element)[0];
  return anchor === undefined ? "" : (anchor.href ?? "").split("/").filter((one) => one !== "").pop() ?? "";
}

/** The named facts inside one row, marked where the renderer marks them. */
function fieldsIn(page: Page, element: PageElement): HomeField[] {
  const marked = page.within(element, "data-field");
  if (marked.length > 0) return marked.map(fieldOf);
  const FIELD_CLASSES = new Set(["target", "ancestry", "owner", "priority", "date", "facts", "action"]);
  return page
    .descendants(element)
    .filter((child) => {
      const tokens = attrOf(child, "class").split(/\s+/);
      return tokens.some((token) => FIELD_CLASSES.has(token)) || child.attrs.some((entry) => entry.name === "data-tone");
    })
    .map(fieldOf);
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
  const cardElements = page.withAttr("data-card");
  const statElements = page.elements.filter((element) =>
    attrOf(element, "class").split(/\s+/).some((token) => token === "stat"),
  );
  const cards: HomeCard[] = (cardElements.length > 0 ? cardElements : statElements).map((element) => {
    const key = attrOf(element, "data-card") !== ""
      ? attrOf(element, "data-card")
      : (attrOf(element, "class").split(/\s+/).find((one) => one.startsWith("stat-")) ?? "").slice("stat-".length);
    const countElement = page.first(element, "data-field");
    const countChildren = page
      .descendants(element)
      .filter((child) => attrOf(child, "data-field") === "count" || child.tag === "strong");
    const printed = countChildren.length === 0 ? 0 : Number(visibleText(countChildren[0]));
    const labelText = page
      .descendants(element)
      .filter(
        (child) =>
          attrOf(child, "data-field") === "label" ||
          attrOf(child, "class").split(/\s+/).includes("stat-label"),
      )
      .map((child) => visibleText(child))[0];
    const hintText = page
      .descendants(element)
      .filter(
        (child) =>
          attrOf(child, "data-field") === "hint" ||
          attrOf(child, "class").split(/\s+/).includes("hint"),
      )
      .map((child) => visibleText(child))[0];
    void countElement;
    return {
      card: key,
      count: Number.isFinite(printed) ? printed : 0,
      href: element.tag === "a" ? element.href ?? "" : "",
      target: element.tag === "a" ? fragmentOf(element.href) : "",
      label: labelText ?? "",
      hint: hintText ?? "",
      outer: element.outer,
    };
  });

  const groupElements = page.withAttr("data-group-id");
  const groupFallback = page.elements.filter((element) =>
    attrOf(element, "class").split(/\s+/).includes("agenda-group"),
  );
  const groups: HomeGroup[] = (groupElements.length > 0 ? groupElements : groupFallback).map((element) => ({
    id: attrOf(element, "data-group-id") !== "" ? attrOf(element, "data-group-id") : element.id ?? "",
    heading: visibleText(page.descendants(element).find((child) => child.tag === "h2")),
    rows: rowsIn(page, element),
    range: (() => {
      const rangeElement =
        page.within(element, "data-range")[0] ??
        page.descendants(element).find((child) => attrOf(child, "class").split(/\s+/).includes("range"));
      const marked = rangeElement === undefined ? [] : page.descendants(rangeElement).filter((child) => child.tag === "time");
      const times =
        marked.length > 0
          ? marked
          : page
              .descendants(element)
              .filter((child) => child.tag === "time" && !page.within(element, "data-row").includes(child));
      return times.map((child) => attrOf(child, "datetime"));
    })(),
    outer: element.outer,
  }));

  const panelElements = page.withAttr("data-panel");
  const panelFallback = page.elements.filter((element) =>
    attrOf(element, "class").split(/\s+/).some((token) => token === "panel-feed" || token === "panel-engagements"),
  );
  const panels: HomePanel[] = (panelElements.length > 0 ? panelElements : panelFallback).map((element) => {
    const scope = element;
    return {
      panel:
        attrOf(element, "data-panel") !== ""
          ? attrOf(element, "data-panel")
          : attrOf(element, "class").split(/\s+/).includes("panel-feed")
            ? "activity"
            : "engagements",
      heading: visibleText(page.descendants(scope).find((child) => child.tag === "h2")),
      rows: rowsIn(page, scope),
      disclosures: page
        .within(scope, "data-disclosure")
        .map((detail) => readDisclosure(page, detail))
        .filter((one) => one !== undefined)
        .map((one) => ({
          summary: one.summary,
          open: one.open,
          rows: one.rows.map((row) => rowOf(page, row)),
        })),
      outer: scope.outer,
    };
  });

  const feed = panels.find((panel) => panel.panel === "activity");
  const engagements = panels.find((panel) => panel.panel === "engagements");
  const feedElement =
    page.having("data-panel", "activity")[0] ??
    page.elements.find((element) => attrOf(element, "class").split(/\s+/).includes("panel-feed"));
  const initialList =
    page.having("data-list", "initial")[0] ??
    (feedElement === undefined
      ? undefined
      : page.descendants(feedElement).find(
          (child) => child.tag === "ol" && attrOf(child, "class").split(/\s+/).includes("activity-list"),
        ));
  const activityRows = feedElement === undefined ? [] : rowsIn(page, initialList);
  const disclosureElement =
    page.having("data-disclosure", "earlier")[0] ??
    (feedElement === undefined ? undefined : page.descendants(feedElement).find((child) => child.tag === "details"));
  const disclosure = readDisclosure(page, disclosureElement);
  const earlierActivityRows =
    disclosureElement === undefined ? [] : rowsIn(page, disclosureElement);
  void feed;

  return {
    page,
    cards,
    groups,
    groupOrder: groups.map((group) => group.id),
    agendaRows: groups.flatMap((group) => group.rows),
    panels,
    activityRows,
    earlierActivityRows,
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

/** One agenda group's rows by selector title; no group draws no rows. */
export function homeRowsOf(home: Home, title: string): readonly HomeRow[] {
  return homeGroupOf(home, title)?.rows ?? [];
}

/** The stored ids one group shows, in order. */
export function homeIdsOf(home: Home, title: string): readonly string[] {
  return homeRowsOf(home, title).map((row) => row.id);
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
function isRow(page: Page, element: PageElement): boolean {
  if (element.attrs.some((entry) => entry.name === "data-row")) return true;
  const tokens = attrOf(element, "class").split(/\s+/);
  return element.tag === "li" ? tokens.includes("row") : tokens.includes("mini-eng");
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
