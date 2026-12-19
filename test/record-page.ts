/**
 * Reading one record detail page — an engagement, a project, a task, a work
 * item or a meeting — the way a person does: the served heading, the linked
 * ancestry, the labelled facts and their one Edit action, then the ordered
 * detail sections with their tallies, child and history rows, sources and
 * actions, and finally the Record management panel with its archive notice,
 * ancestor link, disclosure and forms.
 *
 * Every lookup goes through the page's own markers, which the renderers carry
 * where they compose each part: `data-record="summary"` around the summary,
 * `data-record="facts"` on its definition list, `data-record="edit"` on its one
 * Edit action, `data-record-panel="<heading>"` on every populated panel,
 * `data-record-id` on a row's content (or on a compact row itself) and
 * `data-tally` on a scope's number-first counts. Nothing here reads a class
 * name, an inline style or an exact markup string.
 *
 * One `Page` is built per document, so every lookup reads the same tree, and a
 * lookup that needs a scope fails rather than searching the whole document when
 * that scope is missing.
 */
import assert from "node:assert/strict";
import {
  Page,
  attrOf,
  exactText,
  readDisclosure,
  visibleText,
  type Disclosure,
  type PageElement,
} from "./page-reader.ts";
import { readShell, type LocationEntry, type ShellPage } from "./shell-page.ts";

/** One labelled summary fact: its label, its text and the date it may carry. */
export interface RecordFact {
  readonly label: string;
  /** The fact's visible text, tags stripped. */
  readonly text: string;
  /** The fact's own markup, for an escaping check on the raw HTML. */
  readonly value: string;
  /** The `datetime` of the fact's `time` element, or "" when it has none. */
  readonly datetime: string;
}

/** One anchor as the page shows it: its visible label and its destination. */
export interface RecordAction {
  readonly label: string;
  readonly href: string;
}

/** One date a row states: its readable line and the machine day behind it. */
export interface RowDate {
  /** The visible wording of the date, including its carry label or undated line. */
  readonly text: string;
  /** The semantic `datetime` of the row's own `time` element, or "" when undated. */
  readonly day: string;
}

/** One row of a list: the record it draws, its title and its two destinations. */
export interface RecordRow {
  /** The row's stored record id, read from the marker that draws it. */
  readonly id: string;
  /** The row's detail link label. */
  readonly title: string;
  /** The row's own detail destination. */
  readonly detailHref: string;
  /** The row's own Edit destination. */
  readonly editHref: string;
  /** Every word the row shows, in document order. */
  readonly text: string;
  /** The row's `time` element's `datetime`, or "" when the row has no date. */
  readonly datetime: string;
  /**
   * The row's deadline, read from its own `data-row-date` marker independently
   * of any completion date the row also states.
   */
  readonly due: RowDate;
  /**
   * The row's completion date, read from its own `data-finished-line` marker
   * and `data-history-date` element independently of its deadline, so a
   * finished task states both facts apart.
   */
  readonly finished: RowDate;
}

/** One form as the page serves it: its destination, method and submit label. */
export interface RecordForm {
  readonly action: string;
  readonly method: string;
  /** The form's own submit control's visible label. */
  readonly submitLabel: string;
}

/** One detail panel: its heading, its words, its rows, tallies and actions. */
export interface RecordSection {
  readonly title: string;
  readonly element: PageElement;
  /** Every word inside the panel, heading included. */
  readonly text: string;
  /** The record rows the panel shows, in document order. */
  readonly rows: readonly RecordRow[];
  /** The panel's anchors, in document order. */
  readonly actions: readonly RecordAction[];
  /** The panel's number-first tally phrases, in document order. */
  readonly counts: readonly string[];
  /** The panel's quiet sentences, in document order. */
  readonly empty: readonly string[];
  /** The panel's forms, in document order. */
  readonly forms: readonly RecordForm[];
  /** The rows the panel reveals inside its history disclosures, in order. */
  readonly revealed: readonly RecordRow[];
}

/**
 * The Record management panel: the archive notice with the responsible
 * ancestor, the closed disclosure of an active record's archive control, and
 * the forms that perform restoration or archiving. Direct restoration is the
 * one fieldless POST to the record's own `/unarchive` endpoint whose submit
 * control reads `Restore`; inherited archive guidance names an ancestor link
 * and carries no form at all.
 */
export interface RecordManagement {
  readonly title: string;
  readonly element: PageElement;
  /** The notice's text, or "" when the record is not archived. */
  readonly notice: string;
  /** True when the notice is present as a live `status` region. */
  readonly noticePresent: boolean;
  /** The archived ancestor the notice links, when the archive is inherited. */
  readonly ancestors: readonly RecordAction[];
  /** The archive control's native disclosure, when the record is active. */
  readonly disclosure: Disclosure | undefined;
  /** Every form in the panel, in document order. */
  readonly forms: readonly RecordForm[];
  /** The direct restoration form, when the record is archived by its own flag. */
  readonly restore: RecordForm | undefined;
  /** The archive form, when the record is active. */
  readonly archive: RecordForm | undefined;
  /** The panel's quiet sentences, such as the restore prerequisite. */
  readonly empty: readonly string[];
}

/** True when the element itself carries that attribute, whatever its value. */
function marks(element: PageElement, name: string): boolean {
  return element.attrs.some((entry) => entry.name === name);
}

/** The first element inside the scope carrying that attribute. */
function marked(page: Page, scope: PageElement, name: string): PageElement | undefined {
  return page.within(scope, name)[0];
}

/** The enclosing list item of a row holder, or the holder itself. */
function rowLiOf(holder: PageElement): PageElement {
  if (holder.tag === "li") return holder;
  const ancestors = [...holder.ancestors].reverse();
  return ancestors.find((ancestor) => ancestor.tag === "li") ?? holder;
}

/** Read one row from the marker that draws it. */
function readRow(page: Page, holder: PageElement): RecordRow {
  const li = rowLiOf(holder);
  // A row's content is its own shrinkable track; a compact hierarchy row is a
  // single list item that carries the marker itself.
  const content = marked(page, li, "data-row-content") ?? li;
  const links = page.links(content);
  assert.ok(links.length >= 1, "a row links to the record it draws");
  const title = links[0];
  // The Edit action is the row's pencil: either the anchor beside the row's
  // content in the same list item, or the one nested inside the content beside
  // the row's title. The title anchor is never the edit, because its own
  // destination is the record's detail route.
  const edit = page
    .links(li)
    .find((anchor) => anchor !== title && anchor.href !== undefined && anchor.href.endsWith("/edit"));
  const time = page.descendants(content).find((element) => element.tag === "time");
  return {
    id: attrOf(holder, "data-record-id"),
    title: visibleText(title),
    detailHref: title.href ?? "",
    editHref: edit?.href ?? "",
    text: visibleText(content),
    datetime: attrOf(time, "datetime"),
    due: readDateLine(page, content, "data-row-date"),
    finished: readDateLine(page, content, "data-finished-line"),
  };
}

/** True when the element sits inside a history period disclosure. */
function inHistoryPeriod(element: PageElement): boolean {
  return element.ancestors.some((ancestor) => marks(ancestor, "data-history-period"));
}

/**
 * Every record row inside the scope, in document order. A row inside a history
 * period disclosure is a revealed finished row and is read separately from the
 * active list, so a scope's active rows never silently include hidden history.
 */
function readRows(page: Page, scope: PageElement | undefined, revealed = false): RecordRow[] {
  if (scope === undefined) return [];
  return page
    .within(scope, "data-record-id")
    .filter((holder) => holder.tag === "li" || holder.tag === "span" || holder.tag === "div")
    .filter((holder) => inHistoryPeriod(holder) === revealed)
    .map((holder) => readRow(page, holder));
}

/** One date line read from its own marked element, or an empty date. */
function readDateLine(page: Page, content: PageElement, marker: string): RowDate {
  const carrier = page.within(content, marker)[0];
  if (carrier === undefined) return { text: "", day: "" };
  const time = page.descendants(carrier).find((element) => element.tag === "time");
  return { text: visibleText(carrier), day: attrOf(time, "datetime") };
}

/** Every tally phrase inside the scope, in document order. */
/**
 * The first heading inside an element's own band: the element's own children
 * and the children of its marked head wrappers, never a child section's
 * heading, so a nested group can never supply its parent's title.
 */
function ownHeadingIn(element: PageElement): PageElement | undefined {
  const candidates: PageElement[] = [];
  for (const child of element.children) {
    if (child.tag === "section") continue;
    candidates.push(child);
    if (marks(child, "data-group-head") || marks(child, "data-panel-head") || marks(child, "data-group-toolbar")) {
      candidates.push(...child.children);
    }
  }
  return candidates.find((candidate) => /^h[1-6]$/.test(candidate.tag));
}

/** One heading's visible words without the separately marked history quantity. */
function titleWithoutQuantity(page: Page, heading: PageElement): string {
  const quantities = page.within(heading, "data-quantity").map((element) => visibleText(element));
  let title = visibleText(heading);
  for (const quantity of quantities) {
    if (title.endsWith(` ${quantity}`)) title = title.slice(0, -(quantity.length + 1)).trim();
  }
  return title;
}

/** One section's own heading title, apart from its child sections' headings. */
function ownHeadingTitle(page: Page, element: PageElement): string {
  const heading = ownHeadingIn(element);
  return heading === undefined ? "" : titleWithoutQuantity(page, heading);
}

/** One nested group's own histories and controls, read from its own heading. */
function readCounts(page: Page, scope: PageElement | undefined): string[] {
  if (scope === undefined) return [];
  const phrases: string[] = [];
  for (const tally of page.within(scope, "data-tally")) {
    const items = page.descendants(tally).filter((element) => element.tag === "li");
    if (items.length === 0) {
      phrases.push(visibleText(tally));
      continue;
    }
    for (const item of items) phrases.push(visibleText(item));
  }
  return phrases;
}

/** One labelled tally pair: the count above the written status it counts. */
export interface CountPair {
  /** The count itself, read from its own number. */
  readonly count: number;
  /** The written status label beside the count, as the page words it. */
  readonly label: string;
  /** The stored status token the pair is marked with. */
  readonly status: string;
  /** The badge's semantic tone, so its colour is checked with its word. */
  readonly tone: string;
}

/** One scope's tally: its labelled number-and-label pairs and its item sentence. */
export interface ScopeTally {
  readonly pairs: readonly CountPair[];
  readonly openItems: string;
}

/** One direct part of a panel or a nested group, in document order. */
export interface PanelPart {
  /** `heading`, `group-head`, `header-actions`, `tally`, `open-items`, `rows`, `group` or `text`. */
  readonly kind: string;
  /** The heading or group heading this part carries, else "". */
  readonly title: string;
  /** The record scope a nested group draws, else "". */
  readonly scope: string;
  readonly element: PageElement;
}

/**
 * True when the element sits inside a nested section other than the scope
 * itself: project groups scope their own rows and tallies, so an
 * engagement-wide reading must never pick up a project's figures.
 */
function insideNestedSection(element: PageElement, scope: PageElement): boolean {
  return element.ancestors.some(
    (ancestor) =>
      ancestor.tag === "section" && ancestor !== scope && marks(ancestor, "data-project-scope"),
  );
}

/** Every labelled tally pair of a scope, in document order, zero counts included. */
function readPairs(page: Page, scope: PageElement | undefined): CountPair[] {
  if (scope === undefined) return [];
  // The first tally in document order is the scope's own: a scope that shows an
  // engagement-wide tally before its project groups is read from that one, and
  // a project's totals never overtake it.
  const list = page.within(scope, "data-count-scope")[0];
  if (list === undefined) return [];
  return page
    .descendants(list)
    .filter((element) => element.tag === "li")
    .map((item) => {
      const strong = page.descendants(item).find((element) => element.tag === "strong");
      const badge = page.descendants(item).find((element) => attrOf(element, "data-tone") !== "");
      return {
        count: Number(visibleText(strong)),
        label: visibleText(badge),
        status: attrOf(item, "data-value"),
        tone: attrOf(badge, "data-tone"),
      };
    });
}

/** One scope's open work-item sentence, as the page words it. */
function readOpenItems(page: Page, scope: PageElement | undefined): string {
  if (scope === undefined) return "";
  const phrase = page
    .within(scope, "data-tally")
    .find((element) => attrOf(element, "data-tally") === "open-items");
  return phrase === undefined ? "" : visibleText(phrase);
}

/** The panel's own header actions: the first group outside any nested section. */
function readHeaderActions(page: Page, scope: PageElement | undefined): RecordAction[] {
  if (scope === undefined) return [];
  const group = page
    .within(scope, "data-header-actions")
    .find((element) => !insideNestedSection(element, scope));
  if (group === undefined) return [];
  return page.links(group).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
}

/** One nested group's own header actions, wherever in the group they sit. */
function readGroupHeaderActions(page: Page, scope: PageElement): RecordAction[] {
  const group = page.within(scope, "data-header-actions")[0];
  if (group === undefined) return [];
  return page.links(group).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
}

/** Every form inside the scope, read from its own control and submit label. */
function readForms(page: Page, scope: PageElement | undefined): RecordForm[] {
  if (scope === undefined) return [];
  return page
    .descendants(scope)
    .filter((element) => element.tag === "form")
    .map((form) => {
      const submit = page
        .descendants(form)
        .find((element) => element.tag === "button" || element.tag === "input");
      return {
        action: attrOf(form, "action"),
        method: attrOf(form, "method").toLowerCase(),
        submitLabel: visibleText(submit),
      };
    });
}

/** One rendered record detail page, read through its own markers. */
export class RecordPage {
  readonly shell: ShellPage;
  readonly page: Page;

  constructor(html: string) {
    this.shell = readShell(html);
    this.page = this.shell.page;
  }

  /** The page's one `h1`: the record's served title. */
  title(): string {
    return visibleText(this.shell.soleHeading().heading);
  }

  /** The element of the page's one `h1`, the shell's served record title. */
  heading(): PageElement {
    return this.shell.soleHeading().heading;
  }

  /**
   * Every innermost element inside the marked summary whose visible text is the
   * record's title, in document order. A header that states its title once
   * returns exactly one carrier; a title repeated beside the heading — by a
   * second heading or by a Title fact — returns more than one.
   */
  titleCarriers(): PageElement[] {
    const title = this.title();
    return this.page
      .descendants(this.summary())
      .filter(
        (element) =>
          visibleText(element) === title &&
          !this.page.descendants(element).some((child) => visibleText(child) === title),
      );
  }

  /** The main landmark the record page renders into. */
  main(): PageElement {
    return this.shell.main();
  }

  /** The Location landmark's real entries, linked ancestors included. */
  location(): readonly LocationEntry[] {
    return this.shell.location();
  }

  /** The Location landmark's linked ancestors, in order. */
  ancestry(): readonly RecordAction[] {
    return this.shell.ancestry();
  }

  /** The marked summary surface; a page without one fails here. */
  summary(): PageElement {
    const scopes = this.page.having("data-record", "summary");
    assert.equal(scopes.length, 1, "the record page carries one marked summary");
    return scopes[0];
  }

  /** The marked facts list of the summary; a page without one fails here. */
  factsScope(): PageElement {
    const list = marked(this.page, this.summary(), "data-record");
    assert.ok(list !== undefined, "the summary carries its marked facts list");
    return list;
  }

  /**
   * Every visible `dt` paired with the `dd` beside it inside the marked facts
   * list, in document order; each fact's own `time` element supplies the
   * machine date it displays.
   */
  facts(): RecordFact[] {
    const list = this.factsScope();
    const children = [...list.children];
    const facts: RecordFact[] = [];
    for (let index = 0; index < children.length; index += 1) {
      const term = children[index];
      if (term.tag !== "dt") continue;
      const value = children[index + 1];
      assert.ok(
        value !== undefined && value.tag === "dd",
        `the ${visibleText(term)} fact has the value beside it`,
      );
      const time = this.page.descendants(value).find((element) => element.tag === "time");
      facts.push({
        label: visibleText(term),
        text: visibleText(value),
        value: value.outer,
        datetime: attrOf(time, "datetime"),
      });
    }
    return facts;
  }

  /** One labelled fact from the summary; a missing label fails here. */
  fact(label: string): RecordFact {
    const facts = this.facts().filter((fact) => fact.label === label);
    assert.equal(facts.length, 1, `the summary carries one ${label} fact`);
    return facts[0];
  }

  /** True when the summary carries that labelled fact. */
  hasFact(label: string): boolean {
    return this.facts().some((fact) => fact.label === label);
  }

  /** True when this element is the marked summary surface or sits inside it. */
  inSummary(element: PageElement): boolean {
    return [element, ...element.ancestors].includes(this.summary());
  }

  /**
   * The summary's one Edit action: the visible, labelled anchor inside the
   * record header beside its facts. A link inside the facts list or inside the
   * heading (a board destination) is a fact or the title, not the record's
   * action, so only an anchor direct in the header counts.
   */
  edit(): RecordAction {
    const summary = this.summary();
    // The header's one Edit action is either a direct anchor beside the facts
    // or, on a family that offers more than one header action, the labelled
    // edit control inside the marked action group (a disclosure trigger whose
    // full form destination it names in data-edit-href). A link inside the
    // facts list or inside the heading is a fact or the title, not the action.
    const direct = summary.children.filter((child) => child.tag === "a");
    if (direct.length === 1) {
      return { label: visibleText(direct[0]), href: direct[0].href ?? "" };
    }
    const group = this.page.within(summary, "data-record-actions")[0];
    assert.ok(group !== undefined, "the header carries its action group beside its facts");
    const edits = [...direct, ...this.page.descendants(group)].filter((child) => {
      if (child.tag === "a") return (child.href ?? "").endsWith("/edit");
      return child.tag === "button" && attrOf(child, "data-edit-href") !== "";
    });
    assert.equal(edits.length, 1, "the header carries one labelled edit action");
    const [edit] = edits;
    return {
      label: visibleText(edit),
      href: edit.tag === "a" ? (edit.href ?? "") : attrOf(edit, "data-edit-href"),
    };
  }

  /** Every labelled header action, in the order the header reads them. */
  summaryActions(): readonly RecordAction[] {
    const summary = this.summary();
    const direct = summary.children.filter((child) => child.tag === "a");
    if (direct.length > 0) return direct.map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
    const group = this.page.within(summary, "data-record-actions")[0];
    if (group === undefined) return [];
    return this.page
      .descendants(group)
      .filter((child) => child.tag === "a" || child.tag === "button")
      .map((control) => ({
        label: visibleText(control),
        href: control.tag === "a" ? (control.href ?? "") : attrOf(control, "data-edit-href"),
      }));
  }

  /** Every populated panel, in document order, each read from its own marker. */
  sections(): RecordSection[] {
    return this.page
      .withAttr("data-record-panel")
      .filter((element) => element.tag === "section")
      .map((element) => ({
        title: visibleText(this.page.descendants(element).find((child) => child.tag === "h2")),
        element,
        text: visibleText(element),
        rows: readRows(this.page, element),
        actions: this.page.links(element).map((anchor) => ({
          label: visibleText(anchor),
          href: anchor.href ?? "",
        })),
        counts: readCounts(this.page, element),
        empty: this.page
          .within(element, "data-record")
          .filter((child) => attrOf(child, "data-record") === "empty")
          .map((child) => visibleText(child)),
        forms: readForms(this.page, element),
        revealed: readRows(this.page, element, true),
      }));
  }

  /** The populated panels' headings, in document order. */
  sectionTitles(): string[] {
    return this.sections().map((section) => section.title);
  }

  /**
   * The nested groups of one panel: each inner `section` and its own heading,
   * its rows, counts, actions and quiet sentences. A panel that scopes its work
   * by project or by family keeps those scopes as nested groups, so a reader
   * names the scope it means instead of slicing the panel between two headings.
   */
  groups(scope: PageElement): RecordSection[] {
    return this.page
      .descendants(scope)
      .filter((element) => element.tag === "section")
      .map((element) => ({
        title: ownHeadingTitle(this.page, element),
        element,
        text: visibleText(element),
        rows: readRows(this.page, element),
        actions: this.page.links(element).map((anchor) => ({
          label: visibleText(anchor),
          href: anchor.href ?? "",
        })),
        counts: readCounts(this.page, element),
        empty: this.page
          .within(element, "data-record")
          .filter((child) => attrOf(child, "data-record") === "empty")
          .map((child) => visibleText(child)),
        forms: readForms(this.page, element),
        revealed: readRows(this.page, element, true),
      }));
  }

  /**
   * One nested group's visible history quantities, in document order, each read
   * from the separately marked element that prints it, so a count is never
   * inferred from a history's title or its rows.
   */
  quantities(scope: PageElement): number[] {
    return this.page.within(scope, "data-quantity").map((element) => {
      const text = visibleText(element);
      assert.match(text, /^\d+$/, `a visible history quantity reads as a number, got ${JSON.stringify(text)}`);
      return Number(text);
    });
  }

  /** One group's visible history titles, each read apart from its quantity. */
  historyTitles(scope: PageElement): string[] {
    return this.page
      .descendants(scope)
      .filter((element) => /^h[1-6]$/.test(element.tag))
      .filter((element) => this.page.within(element, "data-quantity").length > 0)
      .map((element) => titleWithoutQuantity(this.page, element));
  }

  /** One section's own visible heading title, apart from any child section's. */
  ownTitle(scope: PageElement): string {
    return ownHeadingTitle(this.page, scope);
  }

  /** One nested group of a panel by its heading; a missing heading fails here. */
  group(scope: PageElement, title: string): RecordSection {
    const found = this.groups(scope).filter((group) => group.title === title);
    assert.equal(found.length, 1, `the panel renders one ${title} group`);
    return found[0];
  }

  /** One populated panel by its heading; a missing heading fails here. */
  section(title: string): RecordSection {
    const found = this.sections().filter((section) => section.title === title);
    assert.equal(found.length, 1, `the record page renders one ${title} section`);
    return found[0];
  }

  /** True when the page renders a panel with that heading. */
  hasSection(title: string): boolean {
    return this.sections().some((section) => section.title === title);
  }

  /**
   * One scope's tally: the four labelled number-and-label pairs in the order the
   * page words them, zero values included, and the open-item sentence beneath
   * them. A nested project group inside the scope is never read into an
   * engagement-wide tally.
   */
  tally(scope: PageElement): ScopeTally {
    return {
      pairs: readPairs(this.page, scope),
      openItems: readOpenItems(this.page, scope),
    };
  }

  /** One panel's own header action group: its labels and destinations, in order. */
  headerActions(scope: PageElement): RecordAction[] {
    return readHeaderActions(this.page, scope);
  }

  /** One nested group's own header actions, such as a project's Open and Add links. */
  groupHeaderActions(scope: PageElement): RecordAction[] {
    return readGroupHeaderActions(this.page, scope);
  }

  /**
   * The direct parts of a panel or a nested group in document order, so a test
   * states which part leads the panel and which follows which, without slicing
   * markup between two headings.
   */
  parts(scope: PageElement): PanelPart[] {
    // A panel head, a project's own head and a tally block each wrap two parts a
    // reader states separately: the word that names the group and the controls
    // or figures beside it. So the wrappers are flattened one level, and every
    // part keeps its place in document order.
    const parts: PanelPart[] = [];
    const headingIn = (element: PageElement): PageElement | undefined => ownHeadingIn(element);
    for (const child of scope.children) {
      const heading = headingIn(child);
      const title = heading === undefined ? "" : titleWithoutQuantity(this.page, heading);
      if (child.tag === "h2") {
        parts.push({ kind: "heading", title, scope: "", element: child });
        continue;
      }
      if (marks(child, "data-header-actions")) {
        parts.push({ kind: "header-actions", title: "", scope: "", element: child });
        continue;
      }
      if (child.tag === "section" && marks(child, "data-tally-block")) {
        parts.push({ kind: "tally", title, scope: "", element: child });
        const items = this.page.within(child, "data-tally").find((inner) => attrOf(inner, "data-tally") === "open-items");
        if (items !== undefined) parts.push({ kind: "open-items", title: "", scope: "", element: items });
        continue;
      }
      if (child.tag === "section") {
        parts.push({ kind: "group", title, scope: attrOf(child, "data-project-scope"), element: child });
        continue;
      }
      if (attrOf(child, "data-tally") === "open-items") {
        parts.push({ kind: "open-items", title: "", scope: "", element: child });
        continue;
      }
      if (marks(child, "data-row-list")) {
        parts.push({ kind: "rows", title: "", scope: "", element: child });
        continue;
      }
      if (marks(child, "data-tally-block")) {
        parts.push({ kind: "tally", title: "", scope: "", element: child });
        const items = child.children.find((inner) => attrOf(inner, "data-tally") === "open-items");
        if (items !== undefined) {
          parts.push({ kind: "open-items", title: "", scope: "", element: items });
        }
        continue;
      }
      if (
        marks(child, "data-panel-head") ||
        marks(child, "data-group-head")
      ) {
        parts.push({ kind: "head", title, scope: "", element: child });
      } else if (child.tag === "p" || child.tag === "dl" || child.tag === "ul") {
        parts.push({ kind: "text", title: "", scope: "", element: child });
      }
      const actions = [child, ...child.children].find(
        (candidate) => marks(candidate, "data-header-actions"),
      );
      if (actions !== undefined) {
        parts.push({ kind: "header-actions", title: "", scope: "", element: actions });
      }
      for (const inner of child.children) {
        if (marks(inner, "data-count-scope")) {
          parts.push({ kind: "tally", title: "", scope: attrOf(inner, "data-count-scope"), element: inner });
        } else if (attrOf(inner, "data-tally") === "open-items") {
          parts.push({ kind: "open-items", title: "", scope: "", element: inner });
        } else if (marks(inner, "data-row-list")) {
          parts.push({ kind: "rows", title: "", scope: "", element: inner });
        } else if (inner.tag === "p") {
          parts.push({ kind: "text", title: "", scope: "", element: inner });
        }
      }
    }
    return parts;
  }

  /** One visible project group of a panel, by the stored id it is scoped to. */
  projectGroup(scope: PageElement, projectId: string): RecordSection {
    const element = this.page
      .having("data-project-scope", projectId)
      .find((candidate) => candidate.tag === "section" && candidate.ancestors.includes(scope));
    assert.ok(element !== undefined, `the panel draws one group for ${projectId}`);
    const group = this.groups(scope).find((candidate) => candidate.element === element);
    assert.ok(group !== undefined, `the group for ${projectId} is read`);
    return group;
  }

  /** One panel's visible project groups, in document order. */
  projectGroups(scope: PageElement): RecordSection[] {
    return this.page
      .within(scope, "data-project-scope")
      .filter((element) => element.tag === "section")
      .flatMap((element) => {
        const group = this.groups(scope).find((candidate) => candidate.element === element);
        return group === undefined ? [] : [group];
      });
  }

  /** Every element of the page in document order, for placement comparisons. */
  order(element: PageElement): number {
    return this.page.elements.indexOf(element);
  }

  /** Every anchor of the main landmark whose destination is exactly that path. */
  linksTo(href: string): RecordAction[] {
    return this.page
      .links(this.main())
      .filter((anchor) => anchor.href === href)
      .map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
  }

  /** The quiet sentences the page shows before its panels, in document order. */
  empties(): string[] {
    return this.page.having("data-record", "empty").map((element) => visibleText(element));
  }

  /** Every record row of the whole page, in document order. */
  rows(): RecordRow[] {
    return readRows(this.page, this.main());
  }

  /**
   * The element of one record row's own detail anchor, the name a reader sees
   * first: the row's linked title, never the pencil beside it.
   */
  rowTitleElement(id: string): PageElement | undefined {
    const holder = this.rowHolder(id);
    if (holder === undefined) return undefined;
    const li = rowLiOf(holder);
    const content = marked(this.page, li, "data-row-content") ?? li;
    return this.page.links(content)[0];
  }

  /** The element of one record row's own pencil edit control, if it draws one. */
  rowEditElement(id: string): PageElement | undefined {
    const holder = this.rowHolder(id);
    if (holder === undefined) return undefined;
    const li = rowLiOf(holder);
    const content = marked(this.page, li, "data-row-content") ?? li;
    const title = this.page.links(content)[0];
    return this.page
      .links(li)
      .find((anchor) => anchor !== title && anchor.href !== undefined && anchor.href.endsWith("/edit"));
  }

  /** The element carrying one stored row id inside this record's main landmark. */
  private rowHolder(id: string): PageElement | undefined {
    const holders = this.page
      .within(this.main(), "data-record-id")
      .filter((holder) => attrOf(holder, "data-record-id") === id);
    assert.equal(holders.length, 1, `the page draws one row for ${id}`);
    return holders[0];
  }

  /**
   * One nested project group's own record-name anchor: the linked project name
   * in the group's summary row, read by the stored id the row is scoped to.
   */
  projectNameElement(projectId: string): PageElement | undefined {
    const holder = this.page
      .having("data-project-row", "")
      .find((element) => attrOf(element, "data-record-id") === projectId);
    return holder === undefined ? undefined : this.page.links(holder)[0];
  }

  /** One panel's own creation control, from the header action group it draws. */
  panelActionElement(scope: PageElement, label: string): PageElement | undefined {
    const head = this.page.within(scope, "data-panel-head")[0];
    const anchors = this.page.links(head).filter((anchor) => visibleText(anchor) === label);
    return anchors.length === 1 ? anchors[0] : undefined;
  }

  /** One nested group's own controls, read from the group head it draws them in. */
  groupActionElement(scope: PageElement, label: string): PageElement | undefined {
    const head = this.page.within(scope, "data-group-head")[0];
    const anchors = this.page.links(head).filter((anchor) => visibleText(anchor) === label);
    return anchors.length === 1 ? anchors[0] : undefined;
  }

  /** One scope's active rows, outside every history disclosure, in order. */
  activeRows(scope?: PageElement): readonly RecordRow[] {
    return readRows(this.page, scope ?? this.main());
  }

  /** One scope's revealed finished rows, inside its history disclosures, in order. */
  revealedRows(scope?: PageElement): readonly RecordRow[] {
    return readRows(this.page, scope ?? this.main(), true);
  }

  /** One row by its stored id; a missing row fails here. */
  row(id: string): RecordRow {
    const found = this.rows().filter((row) => row.id === id);
    assert.equal(found.length, 1, `the page draws one row for ${id}`);
    return found[0];
  }

  /** Every tally phrase the page shows, in document order. */
  counts(): string[] {
    return readCounts(this.page, this.main());
  }

  /** The ordered tuples of title, detail href and edit href a scope's rows carry. */
  rowTuples(scope?: PageElement): [string, string, string][] {
    return readRows(this.page, scope ?? this.main()).map((row) => [
      row.title,
      row.detailHref,
      row.editHref,
    ]);
  }

  /**
   * The ordered source rows of a scope's Sources panel, read inside each row
   * from the source id that row carries. A panel with no sources shows none.
   */
  sourceRows(scope?: PageElement): SourceRowRead[] {
    const panel = scope ?? (this.hasSection("Sources") ? this.section("Sources").element : undefined);
    if (panel === undefined) return [];
    return this.page
      .within(panel, "data-source-id")
      .flatMap((holder) => {
        const row = readSourceRow(this.page, holder);
        return row === undefined ? [] : [row];
      });
  }

  /** One source row by its stored source id; a missing row fails here. */
  source(id: string): SourceRowRead {
    const found = this.sourceRows().filter((row) => row.id === id);
    assert.equal(found.length, 1, `the Sources panel draws one row for ${id}`);
    return found[0];
  }

  /** One source row a person finds under exactly that filename. */
  sourceNamed(filename: string): SourceRowRead {
    const found = this.sourceRows().filter((row) => row.filename === filename);
    assert.equal(found.length, 1, `the Sources panel draws one row for ${filename}`);
    return found[0];
  }

  /**
   * The Record management panel, read from the notice's own `status` role, the
   * ancestor link inside it, the native disclosure and the real forms, so a
   * direct restoration (a form posting to the record's `/unarchive`) is told
   * apart from inherited archive guidance (an ancestor link and no form).
   */
  management(): RecordManagement {
    const section = this.section("Record management");
    const notice = this.page
      .within(section.element, "role")
      .find((element) => attrOf(element, "role") === "status" && element.tag === "div");
    const ancestors =
      notice === undefined
        ? []
        : this.page.links(notice).map((anchor) => ({
            label: visibleText(anchor),
            href: anchor.href ?? "",
          }));
    const disclosureElement = this.page
      .descendants(section.element)
      .find((element) => element.tag === "details");
    const disclosure = readDisclosure(this.page, disclosureElement);
    const forms = readForms(this.page, section.element);
    return {
      title: section.title,
      element: section.element,
      notice: notice === undefined ? "" : visibleText(notice),
      noticePresent: notice !== undefined,
      ancestors,
      disclosure,
      forms,
      restore: forms.find((form) => form.submitLabel === "Restore"),
      archive: forms.find((form) => form.submitLabel === "Confirm archive"),
      empty: section.empty,
    };
  }
}

/** One source row of a meeting's Sources panel, read inside its own row. */
export interface SourceRowRead {
  /** The row's stored source id, read from the marker that draws the row. */
  readonly id: string;
  readonly filename: string;
  readonly format: string;
  /** The readable format name shown before the short code, such as `Plain text`. */
  readonly formatLabel: string;
  /** The row's Download original destination, read by that label inside the row. */
  readonly original: string;
  /** The row's Extracted text destination. */
  readonly text: string;
  /** The row's Passages destination. */
  readonly passages: string;
}

/** Read one source row's own marked fields and its three labelled destinations. */
function readSourceRow(page: Page, holder: PageElement): SourceRowRead | undefined {
  const filename = marked(page, holder, "data-source-filename");
  if (filename === undefined) return undefined;
  const format = marked(page, holder, "data-source-format");
  assert.ok(format !== undefined, "a source row shows its stored format");
  const byLabel = new Map(
    page
      .links(holder)
      .map((anchor) => [visibleText(anchor), anchor.href ?? ""] as const),
  );
  const original = byLabel.get("Download original");
  const text = byLabel.get("Extracted text");
  const passages = byLabel.get("Passages");
  assert.notEqual(original, undefined, "a source row links its original");
  assert.notEqual(text, undefined, "a source row links its text");
  assert.notEqual(passages, undefined, "a source row links its passages");
  // The format description reads the words before the parenthesized short code
  // it contains, so the label is the description alone.
  const labelElement = marked(page, holder, "data-source-format-label");
  const code = exactText(format);
  const labelText = exactText(labelElement);
  const suffix = ` (${code})`;
  const label = labelText.endsWith(suffix) ? labelText.slice(0, -suffix.length) : labelText;
  return {
    id: attrOf(holder, "data-source-id"),
    // Filenames, excerpts and quotes are read exactly as served: decoded once,
    // whitespace preserved, so a stored name reads back byte for byte.
    filename: exactText(filename),
    format: exactText(format),
    formatLabel: label,
    original: original!,
    text: text!,
    passages: passages!,
  };
}

/** Read one rendered record detail page. */
export function readRecord(html: string): RecordPage {
  return new RecordPage(html);
}
