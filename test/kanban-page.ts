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
import { frameOf, presentationOf, resolveValue, statefulFrame, themeTokens, winningDeclarations } from "./style-rules.ts";
import { cascadeStyle } from "./stylesheet.ts";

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

/** One element's declared length in pixels, resolving a `rem` value at 16 px. */
function declaredPx(value: string): number {
  const match = /^(-?[\d.]+)(px|rem)?$/.exec(value.trim());
  if (match === null) return Number.NaN;
  const number = Number(match[1]);
  return match[2] === "rem" ? number * 16 : number;
}

/** One element's declarations, resolved through the theme's own token map. */
function resolvedStyle(
  style: string,
  element: PageElement,
  width: number,
  theme: "light" | "dark",
): Map<string, string> {
  const tokens = themeTokens(style, theme);
  const resolved = new Map<string, string>();
  for (const [property, value] of winningDeclarations(style, frameOf(element), width, theme)) {
    resolved.set(property, resolveValue(value, tokens));
  }
  return resolved;
}

/**
 * The resolved declarations of one rendered element at the laptop width, read
 * through the theme's own tokens: the colour a reader actually sees.
 */
export function drawnStyle(
  style: string,
  element: PageElement,
  theme: "light" | "dark",
): Map<string, string> {
  return resolvedStyle(style, element, LAPTOP_WIDTH, theme);
}

/**
 * The elements of one rendered document carrying an attribute's value, in
 * document order: the hook a rendered lane or card is found by.
 */
export function pageOf(html: string, attr: string, value: string): PageElement {
  const found = new Page(html).withAttr(attr).filter((one) => attrOf(one, attr) === value);
  assert.ok(found.length > 0, `the document renders a ${attr}="${value}" element`);
  return found[0]!;
}

/** The lane's own decorative status dot: the hidden glyph inside its heading. */
export function dotOf(lane: PageElement): PageElement {
  const dot = new Page(lane.outer).elements.find((one) => one.tag === "i" && attrOf(one, "aria-hidden") === "true");
  assert.ok(dot !== undefined, "the lane heading draws its status dot");
  return dot;
}

/**
 * The tone a lane's dot paints, read where the reader meets it: the ink the
 * lane heading itself carries, which the dot takes by `currentColor`. So the
 * assertion checks the colour a person sees beside the status words, in the
 * lane the words belong to, rather than a token named in the stylesheet.
 */
export function laneInk(style: string, lane: PageElement, theme: "light" | "dark"): string {
  const parsed = new Page(lane.outer);
  const heading = parsed.elements.find((one) => one.tag === "h2");
  assert.ok(heading !== undefined, "the lane heading carries its status words");
  const ink = drawnStyle(style, heading, theme).get("color");
  assert.match(ink ?? "", /^#[0-9a-f]{6}$/, `the lane heading paints a resolved ink in ${theme}`);
  const dot = dotOf(lane);
  assert.equal(
    drawnStyle(style, dot, theme).get("background"),
    "currentColor",
    "the dot paints the ink its heading carries",
  );
  return ink!;
}

/**
 * The number of grid tracks the board itself draws at one width and theme, read
 * from the served stylesheet as the element is laid out: four lanes side by
 * side at the laptop width, two below 1000 px and one at 560 px and under.
 */
export function boardTracksOf(html: string, width: number, theme: "light" | "dark"): number {
  const style = cascadeStyle(html);
  const page = new Page(html);
  const board = page.within(boardScope(page), "role")[0];
  assert.ok(board !== undefined, "the page draws its named board group");
  const value = resolvedStyle(style, board, width, theme).get("grid-template-columns") ?? "";
  const repeated = /^repeat\((\d+),/.exec(value.trim());
  if (repeated !== null) return Number(repeated[1]);
  const tracks = value.trim().split(/\s+(?![^(]*\))/).filter((one) => one !== "");
  return tracks.length;
}

/** One lane's heading as a person scans it: where its dot, words and tally sit. */
export interface LaneHeadingGroup {
  /** True when the heading's own contents are packed at the leading edge. */
  readonly atLeadingEdge: boolean;
  /** The resolved ink of the status words inside the heading. */
  readonly nameInk: string;
  /** The resolved ink the tally prints beside those words. */
  readonly countInk: string;
}

/**
 * Read one lane's heading grouping at a width and theme from the complete served
 * cascade: a heading whose contents are spaced apart by the stylesheet, or whose
 * tally is pushed to the trailing edge by a margin, does not group, however the
 * markup nests them. Both the board's own rule and the composed Tasks document's
 * addition are in the cascade, so a leftover trailing-count override is caught.
 */
export function laneHeadingGroupOf(
  style: string,
  page: Page,
  lane: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): LaneHeadingGroup {
  const inner = page.descendants(lane);
  const header = inner.find((one) => one.tag === "header");
  assert.ok(header !== undefined, "the lane heading is its own header");
  const heading = resolvedStyle(style, header, options.width, options.theme);
  const count = inner.find((one) => attrOf(one, "data-field") === "lane-count");
  assert.ok(count !== undefined, "the lane heading prints its tally");
  const tally = resolvedStyle(style, count, options.width, options.theme);
  const name = inner.find((one) => attrOf(one, "data-field") === "lane-name");
  assert.ok(name !== undefined, "the lane heading prints its status words");
  const margin = tally.get("margin-left") ?? "";
  return {
    atLeadingEdge:
      heading.get("justify-content") !== "space-between" &&
      (margin === "" || margin === "0px" || margin === "0"),
    nameInk: resolvedStyle(style, name, options.width, options.theme).get("color") ?? "",
    countInk: tally.get("color") ?? "",
  };
}

/** One card title's ink before and after a visit, at one width and theme. */
export interface TitleInk {
  readonly rest: string;
  readonly visited: string;
}

/**
 * The ink one card's linked title paints at rest and after a visit, read from
 * the complete served cascade in the lane the card sits in, so the Waiting cue
 * is measured where the reader meets it rather than from a token's name.
 */
export function cardTitleInkOf(
  style: string,
  page: Page,
  card: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): TitleInk {
  const inner = page.descendants(card);
  const title = inner.find((one) => attrOf(one, "data-field") === "title");
  assert.ok(title !== undefined, "the card prints its title");
  const anchor = page.links(title)[0];
  assert.ok(anchor !== undefined, "the title is a link");
  // An unvisited anchor matches `:link`, so the resting ink is read there rather
  // than from an unmatched bare rule; the visited ink comes from `:visited`.
  const rest = presentationOf(style, statefulFrame(anchor, ["link"]), options);
  const visited = presentationOf(style, statefulFrame(anchor, ["visited"]), options);
  return { rest: rest.colour, visited: visited.colour };
}
const LAPTOP_WIDTH = 1366;

/**
 * True when one element takes part in the ordinary flow of the card it sits in
 * and so adds to that card's width or height: it is still displayed, and
 * neither it nor any ancestor up to the card is positioned out of flow. A panel
 * anchored absolutely beside the card, or one the stylesheet hides until its
 * disclosure opens, adds nothing; a panel left in normal flow does.
 */
function takesCardSpace(
  style: string,
  card: PageElement,
  element: PageElement,
  width: number,
  theme: "light" | "dark",
): boolean {
  if (resolvedStyle(style, element, width, theme).get("display") === "none") return false;
  // `ancestors` reads outermost first, so the elements between the panel and
  // its own card are the tail of that list, from the card inwards.
  const inner = element.ancestors.slice(element.ancestors.indexOf(card));
  for (const one of [element, ...inner]) {
    const position = resolvedStyle(style, one, width, theme).get("position");
    if (position === "absolute" || position === "fixed") return false;
  }
  return true;
}

/** One card's disclosed panel, measured against the stylesheet that was served. */
export interface CardLayout {
  /** True when a shown fact row would add to the card's own width or height. */
  readonly factsTakeCardSpace: boolean;
  /** True when the shown move form would add to the card's own width or height. */
  readonly moveTakesCardSpace: boolean;
  /** True when the panel's facts are actually shown, so hiding it cannot pass. */
  readonly factsShown: boolean;
  /** True when the panel's form is actually shown and carries its two controls. */
  readonly moveShown: boolean;
  /** Every labelled fact the panel prints, in its own order. */
  readonly factLabels: readonly string[];
  /** True when the trigger shows its own × dismissal while the panel is open. */
  readonly closeShown: boolean;
  /** The declared width of the open panel in pixels, or NaN when it is bounded by a formula. */
  readonly panelWidth: number;
  /** True when the panel's own rule declares a width, so it never fits its trigger. */
  readonly panelDeclaresWidth: boolean;
}

/** The card carrying one stored id inside a board scope, or undefined. */
function boardCardIn(page: Page, scope: PageElement | undefined, taskId: string): PageElement | undefined {
  return page
    .within(scope, "data-record-id")
    .find((one) => attrOf(one, "data-record-id") === taskId);
}

/**
 * A parsed copy of the served page in which the chosen card's disclosure is the
 * one open disclosure, plus the served style blocks in source order. Opening is
 * what a person does and nothing else about the document changes, so the
 * measurement reads the markup and the stylesheet the server itself sent rather
 * than a stand-in built for the test.
 */
function openOnlyDisclosure(html: string, taskId: string): { readonly html: string; readonly style: string } {
  const style = cascadeStyle(html);
  const page = new Page(html);
  const card = boardCardIn(page, boardScope(page), taskId);
  const details =
    card === undefined
      ? undefined
      : page.within(card, "data-disclosure").find((one) => attrOf(one, "data-disclosure") === "options");
  const outer = details?.outer ?? "";
  const opened =
    outer === "" ? html : html.replace(outer, outer.replace(/^<details/, "<details open"));
  return { html: opened, style };
}

/**
 * Measure one card's panel in its open state: whether the disclosed facts and
 * the move form take part in the card's own layout, whether they are shown at
 * all, the facts' own labels in order, the × dismissal's visibility and the
 * panel's declared width. Both layout participation and visibility are reported
 * separately, so a stylesheet that merely hides the panel cannot pass.
 */
export function cardLayoutOf(
  html: string,
  taskId: string,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): CardLayout {
  const opened = openOnlyDisclosure(html, taskId);
  const page = new Page(opened.html);
  const card = boardCardIn(page, boardScope(page), taskId);
  assert.ok(card !== undefined, `the page shows a card for ${taskId}`);
  const style = opened.style;
  // The panel's own five facts, read inside the panel so the closed face's own
  // repeats of the client and the date are never counted as panel facts.
  const panel = page.within(card, "data-options-panel")[0];
  const facts = page
    .within(panel, "data-field")
    .filter((one) => FACT_NAMES.includes(attrOf(one, "data-field") as (typeof FACT_NAMES)[number]));
  const form = page.within(panel, "data-form").find((one) => attrOf(one, "data-form") === "move");
  const close = page.within(card, "data-close")[0];
  const width = panel === undefined ? "" : resolvedStyle(style, panel, options.width, options.theme).get("width") ?? "";
  const panelWidth = declaredPx(width);
  return {
    factsTakeCardSpace: facts.some((one) => takesCardSpace(style, card!, one, options.width, options.theme)),
    moveTakesCardSpace:
      form !== undefined && takesCardSpace(style, card!, form, options.width, options.theme),
    factsShown: facts.length === 5 && facts.every((one) => !isHidden(style, one, options)),
    moveShown:
      form !== undefined &&
      !isHidden(style, form, options) &&
      page.descendants(form).filter((one) => one.tag === "select").length === 1 &&
      page.descendants(form).filter((one) => one.tag === "button").length === 1 &&
      page
        .descendants(form)
        .filter((one) => one.tag === "select" || one.tag === "button")
        .every((one) => shownWithAncestors(style, one, options)),
    factLabels: page.descendants(card).filter((one) => one.tag === "dt").map((one) => visibleText(one)),
    closeShown: close !== undefined && !isHidden(style, close, options),
    panelWidth,
    panelDeclaresWidth: width !== "",
  };
}

/** True when one element is hidden outright by the served stylesheet. */
function isHidden(
  style: string,
  element: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): boolean {
  return resolvedStyle(style, element, options.width, options.theme).get("display") === "none";
}

/**
 * True when an element is shown together with every ancestor that holds it, so a
 * control the stylesheet hides inside a wrapper of the opened disclosure cannot
 * count as shown merely by being present in the markup.
 */
function shownWithAncestors(
  style: string,
  element: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): boolean {
  return [...element.ancestors, element].every((one) => !isHidden(style, one, options));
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

/** One card by its stored id, inside any lane, or undefined. */
export function cardOfId(board: KanbanPage, id: string): BoardCard | undefined {
  for (const lane of board.lanes) {
    const found = lane.cards.find((card) => card.id === id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The lane a stored task id is displayed in, or "" when no lane shows it. */
export function laneOfTask(board: KanbanPage, id: string): string {
  return board.lanes.find((lane) => lane.cards.some((card) => card.id === id))?.kind ?? "";
}
