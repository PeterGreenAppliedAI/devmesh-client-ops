/**
 * Reading a client detail page the way a person does: by the panel a fact sits
 * in, the row a record occupies, the words printed beside it and the
 * destination its own link carries.
 *
 * One `Page` from `test/page-reader.ts` reads one GET response. Every lookup is
 * scoped: an engagement is found by its stored id inside the Engagements
 * panel, a project only inside its own engagement, a task, work item or meeting
 * only inside the panel that shows it, and a creation link only inside the
 * section that owns it. A scope that is missing stays empty, so no lookup can
 * silently fall back to a similar-looking link elsewhere on the page; a lookup
 * that needs a scope fails when that scope is missing instead.
 */
import assert from "node:assert/strict";
import { attrOf, decodeText, fragmentOf, glyphIn, graphicsAround, Page, visibleText, type LinkGraphics, type PageElement } from "./page-reader.ts";

/** One anchor as a person reads it: its whole name and its actual destination. */
export interface ClientLink {
  readonly label: string;
  readonly href: string;
}

/** One labelled profile fact, in the order the Profile panel prints it. */
export interface ClientFact {
  readonly label: string;
  readonly value: string;
}

/**
 * The Profile card's leading Hourly rate row: the words the page displays as
 * its label and value (the stored amount with its dollar prefix, or the
 * `Not set` wording), the state the reader can check without parsing the text,
 * the actions the row offers (Edit rate / Cancel / Save rate), and whether it
 * precedes the text facts the Profile section prints. Read from the row's own
 * data attributes and visible text so a person's view of it is what is checked.
 */
export interface ProfileRate {
  readonly label: string;
  readonly value: string;
  readonly state: string;
  readonly editLabel: string;
  readonly cancelLabel: string;
  readonly saveLabel: string;
  readonly fieldName: string;
  readonly fieldValue: string;
  /** True when the row is drawn before every text fact the Profile panel prints. */
  readonly leadsFacts: boolean;
}

/** One printed tally phrase: its leading count and the wording that follows. */
export interface CountPhrase {
  readonly count: number;
  readonly wording: string;
}

/** One form the page offers, with the action it actually posts to. */
export interface ClientForm {
  readonly action: string;
  readonly method: string;
  readonly labels: readonly string[];
}

/** The priority words the task row prints ahead of the owner. */
const PRIORITY_WORDS: readonly string[] = ["Low", "Normal", "High"];

/** One element's own class names, split as the markup writes them. */
function classesOf(element: PageElement): readonly string[] {
  return (attrOf(element, "class") ?? "").split(/\s+/).filter((name) => name !== "");
}

/** One element's tag, the name a reader compares against. */
function elementTag(element: PageElement): string {
  return element.tag;
}

function anchorsIn(page: Page, scope: PageElement | undefined): readonly ClientLink[] {
  return page.links(scope).map((element) => ({
    label: visibleText(element),
    href: element.href ?? "",
  }));
}

function firstMarked(
  page: Page,
  scope: PageElement | undefined,
  name: string,
  value: string,
): PageElement | undefined {
  return firstMarkedIn(page, scope, name, value);
}

/** The one element inside `scope` carrying that attribute with that value. */
function firstMarkedIn(
  page: Page,
  scope: PageElement | undefined,
  name: string,
  value: string,
): PageElement | undefined {
  const found = page.within(scope, name).filter((element) => attrOf(element, name) === value);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The text a single element prints itself, with every child element's own
 * markup removed: for a work row that is the plain run beside its title, which
 * is where the displayed priority and the owner sit together.
 */
function ownText(element: PageElement | undefined): string {
  if (element === undefined) return "";
  let raw = element.outer;
  for (const child of element.children) raw = raw.split(child.outer).join(" ");
  raw = raw.replace(/<[^>]*>/g, " ");
  return decodeText(raw).replace(/\s+/g, " ").trim();
}

/** The count a number-first tally phrase leads with, or undefined. */
function leadingCount(phrase: string): number | undefined {
  const match = /^(\d+)\s+\S/.exec(phrase.trim());
  return match === null ? undefined : Number(match[1]);
}

/** The tally phrases printed inside a scope, in document order. */
function tallyPhrases(page: Page, scope: PageElement | undefined): readonly CountPhrase[] {
  const phrases: CountPhrase[] = [];
  for (const item of page.descendants(scope).filter((element) => element.tag === "li")) {
    const text = visibleText(item);
    const count = leadingCount(text);
    if (count === undefined) continue;
    phrases.push({ count, wording: text.trim().replace(/^\d+\s+/, "") });
  }
  return phrases;
}

/** The tally-label phrases printed inside a scope, in document order. */
function tallyLabels(page: Page, scope: PageElement | undefined): readonly string[] {
  return page
    .within(scope, "data-fact")
    .filter((element) => attrOf(element, "data-fact") === "tally-label")
    .map((element) => visibleText(element))
    .filter((text) => text !== "");
}

/** The badge a scope shows, as its readable text, or "". */
function badgeText(page: Page, scope: PageElement | undefined): string {
  const badge = page.within(scope, "data-tone")[0];
  return visibleText(badge);
}

/** One row of work or a meeting, read through its own marked row. */
export class ClientRow {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The stored id this row states where it is rendered. */
  get id(): string {
    return attrOf(this.element, "data-record-id");
  }

  /** The row's own content group: its title, badges, plain run and date. */
  get content(): PageElement {
    return attrOf(this.element, "data-row-content") !== ""
      ? this.element
      : this.page.within(this.element, "data-row-content")[0] ?? this.element;
  }

  /** The linked record title, as the row shows it. */
  get title(): string {
    return visibleText(this.page.links(this.content)[0]);
  }

  /** The record's own detail destination. */
  get href(): string {
    return this.page.links(this.content)[0]?.href ?? "";
  }

  /** The row's own status scope, where its status word and badge sit together. */
  get statusElement(): PageElement | undefined {
    return firstMarkedIn(this.page, this.content, "data-fact", "status");
  }

  /** The element that carries the row's status word together with its tone. */
  get statusBadgeElement(): PageElement | undefined {
    const scope = this.statusElement ?? this.content;
    return this.page.within(scope, "data-tone")[0];
  }

  /**
   * The workflow status the row badges: the badge inside the row's own status
   * fact, as the same element carries both the printed word and its tone. A row
   * that states no status fact (a decision states its state instead) reads the
   * badge its row shows.
   */
  get statusBadge(): { readonly word: string; readonly tone: string } {
    const badge = this.statusBadgeElement;
    return { word: visibleText(badge), tone: attrOf(badge, "data-tone") };
  }

  /** The workflow status word the row badges. */
  get status(): string {
    return this.statusBadge.word;
  }

  /** The displayed priority, read from the row's own priority scope. */
  get priority(): string {
    return visibleText(this.priorityElement);
  }

  /** The row's own priority scope, where the word and its glyph sit together. */
  get priorityElement(): PageElement | undefined {
    return firstMarkedIn(this.page, this.content, "data-fact", "priority");
  }

  /** The decorative glyph the row actually draws beside its priority word. */
  get priorityGlyph(): string {
    return glyphIn(this.priorityElement);
  }

  /** The owner as printed in the row's own owner scope. */
  get owner(): string {
    return visibleText(firstMarkedIn(this.page, this.content, "data-fact", "owner"));
  }

  /**
   * The decorative initials the row prints beside its owner's name, read from
   * the owner fact's own scope so a sibling row's avatar is never picked up.
   */
  get ownerInitials(): string {
    const fact = firstMarkedIn(this.page, this.content, "data-fact", "owner");
    if (fact === undefined) return "";
    const scope =
      [...fact.ancestors]
        .reverse()
        .find((element) => elementTag(element) === "span" && classesOf(element).includes("owner")) ?? fact;
    const tile = this.page
      .descendants(scope)
      .find((element) => classesOf(element).includes("avatar"));
    return visibleText(tile);
  }

  /** The row's own urgency scope, where the line and its ink sit together. */
  get urgencyElement(): PageElement | undefined {
    return firstMarkedIn(this.page, this.content, "data-fact", "urgency");
  }

  /** The applicable urgency the row prints, or "" when it has none. */
  get urgency(): string {
    return visibleText(this.urgencyElement);
  }

  /** The stored kind a decision row states, when its row is not a task. */
  get kind(): string {
    return visibleText(firstMarkedIn(this.page, this.content, "data-fact", "kind"));
  }

  /** The month-and-day tile the row shows, as its printed words. */
  get tile(): string {
    return visibleText(firstMarkedIn(this.page, this.content, "data-fact", "tile"));
  }

  /** The month word alone, from the row's decorative tile. */
  get tileMonth(): string {
    const tile = firstMarkedIn(this.page, this.content, "data-fact", "tile");
    return visibleText(this.page.descendants(tile).find((element) => element.tag === "small"));
  }

  /** The day alone, from the row's decorative tile. */
  get tileDay(): string {
    const tile = firstMarkedIn(this.page, this.content, "data-fact", "tile");
    return visibleText(this.page.descendants(tile).find((element) => element.tag === "b"));
  }

  /** The row's own date element, which carries both the displayed and stored form. */
  get time(): PageElement | undefined {
    return this.page.within(this.content, "datetime")[0];
  }

  /** The date as the row displays it. */
  get date(): string {
    return visibleText(this.time);
  }

  /** The date as the row stores it. */
  get datetime(): string {
    return attrOf(this.time, "datetime");
  }

  /** The row's own Edit control, with the accessible name it carries. */
  get edit(): ClientLink | undefined {
    const row = [...this.element.ancestors].reverse().find((element) => element.tag === "li");
    const found = anchorsIn(this.page, row ?? this.element).filter((link) => link.href.endsWith("/edit"));
    return found.length === 1 ? found[0] : undefined;
  }

  /** The row's own Edit destination. */
  get editHref(): string {
    return this.edit?.href ?? "";
  }

  /** The accessible name the row's Edit control carries, or "". */
  get editName(): string {
    return this.edit?.label ?? "";
  }
}

/** One panel of the client page: its title, its rows, its links and its prose. */
export class ClientSection {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The panel's own key: its work group slug or its panel name. */
  get key(): string {
    return attrOf(this.element, "data-work-group") || attrOf(this.element, "data-panel");
  }

  /**
   * The panel's own heading: a card's `h2`, or, for a nested work category
   * inside a card, that category's own `h3` band heading. A nested group is
   * distinguished by its own marked key and states its own heading, so a
   * reader never infers the group from the card that contains it.
   */
  get title(): string {
    const heading = this.page
      .descendants(this.element)
      .find((element) => element.tag === "h2" || element.tag === "h3");
    return visibleText(heading);
  }

  /**
   * True when this scope is a nested category group inside another card rather
   * than a top-level card: a marked section that sits inside another marked
   * section is a nested band, while every marked section directly in the page's
   * flow is a card of its own whatever its key.
   */
  get nested(): boolean {
    if (attrOf(this.element, "data-work-group") === "") return false;
    return this.element.ancestors.some(
      (ancestor) =>
        ancestor.tag === "section" &&
        (attrOf(ancestor, "data-panel") !== "" || attrOf(ancestor, "data-work-group") !== ""),
    );
  }

  /** Every anchor inside this panel alone, in document order. */
  get links(): readonly ClientLink[] {
    return anchorsIn(this.page, this.element);
  }

  /** The one anchor labelled exactly `label` in this panel, if it exists. */
  link(label: string): ClientLink | undefined {
    const found = this.links.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The quiet sentences this panel prints outside any record row. */
  get guidance(): readonly string[] {
    return this.page
      .descendants(this.element)
      .filter(
        (element) =>
          element.tag === "p" &&
          attrOf(element, "data-fact") === "" &&
          this.page.links(element).length === 0 &&
          !this.page.inside(element, "data-record-id") &&
          !this.page.inside(element, "data-engagement-id") &&
          !this.page.inside(element, "data-project-row"),
      )
      .map((element) => visibleText(element))
      .filter((text) => text !== "");
  }

  /** The tally phrases this panel prints, in document order. */
  get tally(): readonly CountPhrase[] {
    return tallyPhrases(this.page, this.element);
  }

  /** Every work or meeting row this panel shows, in document order. */
  get rows(): readonly ClientRow[] {
    return this.page
      .within(this.element, "data-record-id")
      .map((element) => new ClientRow(this.page, element));
  }
  /** The one row carrying that stored id inside this panel, if it exists. */
  row(id: string): ClientRow | undefined {
    const found = this.page
      .within(this.element, "data-record-id")
      .filter((element) => attrOf(element, "data-record-id") === id);
    return found.length === 1 ? new ClientRow(this.page, found[0]) : undefined;
  }

  /** Every form this panel offers, with the action it posts to. */
  get forms(): readonly ClientForm[] {
    return this.page.within(this.element, "action").map((element) => ({
      action: attrOf(element, "action"),
      method: attrOf(element, "method").toLowerCase(),
      labels: this.page
        .within(element, "value")
        .map((control) => attrOf(control, "value"))
        .concat(visibleText(this.page.descendants(element).find((child) => child.tag === "button"))),
    }) as ClientForm);
  }
}

/** One project listed inside its own engagement row, with its own counts. */
export class ClientProject {
  readonly href: string;
  readonly name: string;
  readonly status: string;
  readonly id: string;
  /** The project's own four labelled task counts, in workflow order. */
  readonly counts: readonly CountPhrase[];

  constructor(href: string, name: string, status: string, id: string, counts: readonly CountPhrase[]) {
    this.href = href;
    this.name = name;
    this.status = status;
    this.id = id;
    this.counts = counts;
  }
}

/** The labelled counts a scope prints, as its count plus the label beside it. */
function labelledCountsIn(page: Page, scope: PageElement | undefined): readonly CountPhrase[] {
  const phrases: CountPhrase[] = [];
  for (const item of page.descendants(scope).filter((element) => element.tag === "li")) {
    const strong = page.descendants(item).find((element) => element.tag === "strong");
    if (strong === undefined) continue;
    const count = Number(visibleText(strong));
    if (Number.isNaN(count)) continue;
    const wording = visibleText(page.descendants(item).find((element) => attrOf(element, "data-tone") !== ""));
    phrases.push({ count, wording });
  }
  return phrases;
}

/** One engagement row: its name, its status, its projects, its tally and its Add. */
export class ClientEngagement {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The engagement's own stored id, read from the row that states it. */
  get id(): string {
    return attrOf(this.element, "data-engagement-id");
  }

  /** The linked engagement name. */
  get name(): string {
    const line = firstMarked(this.page, this.element, "data-fact", "name");
    return visibleText(this.page.links(line)[0]);
  }

  /** The engagement's own detail destination. */
  get href(): string {
    return this.page.links(firstMarked(this.page, this.element, "data-fact", "name"))[0]?.href ?? "";
  }

  /** The engagement's stored status, as the row badges it. */
  get status(): string {
    return badgeText(this.page, firstMarked(this.page, this.element, "data-fact", "name"));
  }

  /**
   * The engagement's own status badge on its name line: the word a person
   * reads and the tone that word means, read from the same element.
   */
  get statusBadge(): { readonly word: string; readonly tone: string } {
    const badge = this.page.within(firstMarked(this.page, this.element, "data-fact", "name"), "data-tone")[0];
    return { word: visibleText(badge), tone: attrOf(badge, "data-tone") };
  }

  /** The labelled tally of this engagement alone, in workflow order. */
  get tally(): readonly CountPhrase[] {
    return labelledCountsIn(this.page, firstMarked(this.page, this.element, "data-fact", "tally"));
  }

  /** Every tally label this engagement's row prints, in document order. */
  get tallyLabels(): readonly string[] {
    return tallyLabels(this.page, this.element);
  }

  /** The project rows this engagement lists, in document order. */
  get projects(): readonly ClientProject[] {
    return this.page
      .links(this.element)
      .filter((anchor) => /^\/projects\/[^/]+$/.test(anchor.href ?? ""))
      .map((anchor) => {
        const row = [...anchor.ancestors].reverse().find((element) => element.tag === "li");
        const name = visibleText(anchor);
        const status = this.page
          .within(row, "data-tone")
          .filter((badge) => !this.page.inside(badge, "data-fact"))
          .map((badge) => visibleText(badge))
          .join(" ");
        return new ClientProject(
          anchor.href ?? "",
          name,
          status,
          (anchor.href ?? "").replace(/^\/projects\//, ""),
          labelledCountsIn(this.page, firstMarkedIn(this.page, row, "data-fact", "project-counts")),
        );
      });
  }

  /** The one project of this engagement carrying that stored id, if listed. */
  project(id: string): ClientProject | undefined {
    const found = this.projects.filter((project) => project.href === `/projects/${id}`);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The engagement's own scoped Add project action. */
  get addProject(): ClientLink | undefined {
    const scope = firstMarked(this.page, this.element, "data-fact", "add-project");
    const found = anchorsIn(this.page, scope);
    return found.length === 1 ? found[0] : undefined;
  }

  /** This engagement's own missing-project sentence, if it prints one. */
  get guidance(): readonly string[] {
    return this.page
      .descendants(this.element)
      .filter(
        (element) =>
          element.tag === "p" &&
          attrOf(element, "data-fact") === "" &&
          this.page.links(element).length === 0 &&
          !this.page.inside(element, "data-project-row") &&
          !this.page.inside(element, "data-project-id"),
      )
      .map((element) => visibleText(element))
      .filter((text) => text !== "");
  }
}

/** The composed header of the client page: its name, status, count and Edit. */
export class ClientHeader {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The page's one heading, as the header shows the stored name. */
  get name(): string {
    return visibleText(this.page.descendants(this.element).find((element) => element.tag === "h1"));
  }

  /** The record type the header names. */
  get type(): string {
    return visibleText(this.page.descendants(this.element).find((element) => element.tag === "p"));
  }

  /** The workflow status the header badges. */
  get status(): string {
    return badgeText(this.page, this.element);
  }

  /**
   * The header's own status badge: the word a person reads beside the name and
   * the tone that word means, read from the same element.
   */
  get statusBadge(): { readonly word: string; readonly tone: string } {
    const badge = this.page.within(this.element, "data-tone")[0];
    return { word: visibleText(badge), tone: attrOf(badge, "data-tone") };
  }

  /** The visible-engagement count the header words. */
  get engagementCount(): number {
    const phrase = visibleText(firstMarked(this.page, this.element, "data-fact", "engagement-count"));
    return leadingCount(phrase) ?? 0;
  }

  /** The decorative initials the hero spells from the stored name. */
  get initials(): string {
    return visibleText(firstMarked(this.page, this.element, "data-fact", "initials"));
  }

  /**
   * The header's own actions in the order the header reads them: every anchor
   * and button inside the banner, the Start timer trigger before the named
   * Edit client anchor. A button contributes the destination it names (its
   * `data-edit-href`) and otherwise an empty href, so the reader never invents
   * a link for a popover trigger.
   */
  get actions(): readonly ClientLink[] {
    return this.page
      .descendants(this.element)
      .filter((element) => element.tag === "a" || element.tag === "button")
      .map((element) => ({
        label: visibleText(element),
        href: element.tag === "a" ? (element.href ?? "") : attrOf(element, "data-edit-href"),
      }));
  }

  /** The header's own Edit client action. */
  get edit(): ClientLink | undefined {
    const found = anchorsIn(this.page, this.element).filter((link) => link.label === "Edit client");
    return found.length === 1 ? found[0] : undefined;
  }
}

/** One rendered client detail page, read panel by panel. */
export class ClientPage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** The composed header the page opens on. */
  get header(): ClientHeader | undefined {
    const found = this.page.withAttr("data-client-header").length === 1
      ? this.page.withAttr("data-client-header")[0]
      : undefined;
    return found === undefined ? undefined : new ClientHeader(this.page, found);
  }

  /** The one board link of the jump bar, with the graphics on either side of its label. */
  get boardLink(): LinkGraphics | undefined {
    const nav = this.page.elements.find(
      (element) => element.tag === "nav" && attrOf(element, "aria-label") === "Client sections",
    );
    const found = this.page
      .links(nav)
      .filter((anchor) => visibleText(anchor) === "Client board")
      .map((anchor) => graphicsAround(anchor));
    return found.length === 1 ? found[0] : undefined;
  }

  /** The page's own jump bar, as its labelled links. */
  get jump(): readonly ClientLink[] {
    const nav = this.page.elements.find((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Client sections");
    return anchorsIn(this.page, nav);
  }

  /** Every marked panel of the page, in document order. */
  get sections(): readonly ClientSection[] {
    return this.page
      .elements.filter(
        (element) =>
          element.tag === "section" &&
          (attrOf(element, "data-panel") !== "" || attrOf(element, "data-work-group") !== ""),
      )
      .map((element) => new ClientSection(this.page, element));
  }

  /** The one panel with that key or heading, if it exists. */
  section(keyOrTitle: string): ClientSection | undefined {
    const byKey = this.sections.filter((section) => section.key === keyOrTitle);
    if (byKey.length === 1) return byKey[0];
    const byTitle = this.sections.filter((section) => section.title === keyOrTitle);
    return byTitle.length === 1 ? byTitle[0] : undefined;
  }

  /**
   * The nested work-category sections inside one card, in document order. Each
   * group carries its own marker key and its own heading, so the order a reader
   * meets the populated categories is read from the page rather than inferred
   * from the order records were stored.
   */
  categoriesIn(section: ClientSection | undefined): readonly ClientSection[] {
    if (section === undefined) return [];
    return this.page
      .descendants(section.element)
      .filter((element) => element.tag === "section" && attrOf(element, "data-work-group") !== "")
      .map((element) => new ClientSection(this.page, element));
  }

  /** The ordered profile facts the Profile panel prints. */
  get profile(): readonly ClientFact[] {
    const section = this.section("profile");
    if (section === undefined) return [];
    const facts: ClientFact[] = [];
    let pending = "";
    for (const element of this.page.descendants(section.element)) {
      if (element.tag === "dt") pending = visibleText(element);
      else if (element.tag === "dd" && pending !== "") {
        facts.push({ label: pending, value: visibleText(element) });
        pending = "";
      }
    }
    return facts;
  }

  /**
   * The Profile card's always-visible Hourly rate row: its displayed label and
   * value, the state the row carries, the three actions it offers and the
   * value its editor starts from. Undefined when the page prints no such row.
   */
  get profileRate(): ProfileRate | undefined {
    const section = this.section("profile");
    if (section === undefined) return undefined;
    const row = this.page
      .descendants(section.element)
      .find((element) => element.attrs.some((entry) => entry.name === "data-profile-rate"));
    if (row === undefined) return undefined;
    const inRow = this.page.descendants(row);
    const fact = (name: string): PageElement | undefined =>
      inRow.find((element) => attrOf(element, "data-fact") === name);
    const labelCell = fact("rate-name");
    const valueCell = fact("rate-value");
    const actionWithClass = (hook: string): string => {
      const found = inRow.find((element) =>
        (attrOf(element, "class") ?? "").split(/\s+/).includes(hook),
      );
      return found === undefined ? "" : visibleText(found);
    };
    const input = inRow.find(
      (element) => element.tag === "input" && attrOf(element, "name") === "hourlyRate",
    );
    const submit = inRow.find(
      (element) => element.tag === "button" && attrOf(element, "type") === "submit",
    );
    const ordered = this.page.descendants(section.element);
    const firstFact = ordered.find((element) => element.tag === "dt");
    const rowAt = ordered.indexOf(row);
    const factAt = firstFact === undefined ? -1 : ordered.indexOf(firstFact);
    return {
      label: labelCell === undefined ? "" : visibleText(labelCell),
      value: valueCell === undefined ? "" : visibleText(valueCell),
      state:
        (valueCell === undefined ? "" : attrOf(valueCell, "data-rate-state")) ??
        attrOf(row, "data-rate-state") ??
        "",
      editLabel: actionWithClass("edit-rate"),
      cancelLabel: actionWithClass("edit-cancel"),
      saveLabel: submit === undefined ? "" : visibleText(submit),
      fieldName: input === undefined ? "" : attrOf(input, "name") ?? "",
      fieldValue: input === undefined ? "" : attrOf(input, "value") ?? "",
      leadsFacts: factAt < 0 || rowAt < factAt,
    };
  }

  /** Every engagement row the page renders, in document order. */
  get engagements(): readonly ClientEngagement[] {
    return this.page
      .withAttr("data-engagement-id")
      .map((element) => new ClientEngagement(this.page, element));
  }

  /** The one engagement carrying that stored id, if the page renders it. */
  engagement(id: string): ClientEngagement | undefined {
    const found = this.page
      .withAttr("data-engagement-id")
      .filter((element) => attrOf(element, "data-engagement-id") === id);
    return found.length === 1 ? new ClientEngagement(this.page, found[0]) : undefined;
  }

  /** Every quiet sentence the page prints outside a record row, in order. */
  get guidance(): readonly string[] {
    return this.sections.flatMap((section) => section.guidance);
  }

  /** The Record management panel's own controls. */
  get management(): ClientSection | undefined {
    return this.section("record-management");
  }

  /** The Current tasks rows, in document order. */
  get tasks(): readonly ClientRow[] {
    return this.section("current-tasks")?.rows ?? [];
  }

  /** The Decisions rows, in document order. */
  get items(): readonly ClientRow[] {
    return this.section("decisions")?.rows ?? [];
  }

  /** The meeting history's rows, in document order. */
  get meetings(): readonly ClientRow[] {
    return this.meetingsSection?.rows ?? [];
  }

  /**
   * The Meetings panel, whichever composition draws it: the client profile's
   * own marked work panel, or a record page's marked detail panel. The panel a
   * person reads is the one found, so a record page that shows the same
   * Meetings panel supplies its own section rather than the reader assuming
   * the client page's layout.
   */
  get meetingsSection(): ClientSection | undefined {
    const found = this.page.elements.filter(
      (element) =>
        element.tag === "section" &&
        (attrOf(element, "data-panel") === "meetings" || attrOf(element, "data-record-panel") === "Meetings"),
    );
    return found.length === 1 ? new ClientSection(this.page, found[0]) : undefined;
  }

  /**
   * The one meeting row carrying that stored id, in the Meetings panel. A page
   * with no Meetings panel, or with two, fails here rather than silently
   * reading a row from somewhere else.
   */
  meeting(id: string): ClientRow | undefined {
    const section = this.meetingsSection;
    assert.ok(section !== undefined, "the page carries one Meetings panel");
    return section.row(id);
  }

  /**
   * The shell's Location landmark as a person reads it: the named entries in
   * order, each entry's readable label and its href when it is a real link. The
   * decorative chevrons between two entries print no name, so they are left out
   * here the same way the shell's own breadcrumb reader leaves them out.
   */
  get location(): readonly ClientLink[] {
    const nav = this.page.elements.find(
      (element) => element.tag === "nav" && attrOf(element, "aria-label") === "Location",
    );
    if (nav === undefined) return [];
    return this.page
      .descendants(nav)
      .filter((element) => element.tag === "li" && attrOf(element, "aria-hidden") === "")
      .map((entry) => {
        const anchor = this.page.descendants(entry).find((child) => child.tag === "a");
        return {
          label: visibleText(anchor ?? this.page.descendants(entry).find((child) => child.tag === "span")),
          href: anchor?.href ?? "",
        };
      });
  }

  /**
   * The element a jump link's fragment lands on: the section wrapper the page
   * marks with that id, or undefined when the fragment names no element on this
   * page. A jump link that lands nowhere fails here instead of being trusted.
   */
  jumpTarget(href: string): PageElement | undefined {
    const fragment = fragmentOf(href);
    if (fragment === "") return undefined;
    return this.page.byId(fragment);
  }

  /** Every panel heading the jump target of `href` holds, in document order. */
  jumpTargetTitles(href: string): readonly string[] {
    const target = this.jumpTarget(href);
    if (target === undefined) return [];
    return this.page
      .descendants(target)
      .filter((element) => element.tag === "h2")
      .map((element) => visibleText(element));
  }
}
