/**
 * Reading one application shell the way a person does: its two navigation
 * presentations, the Location breadcrumb, the main landmark and its heading,
 * the skip link's target and the native disclosures.
 *
 * The rail and the phone Menu carry the same fragment twice, so the document
 * names exactly two navigation copies with one static attribute each
 * (`data-shell="rail"` and `data-shell="phone-menu"`). Inside a copy the three
 * navigation landmarks are found by their existing accessible names — Primary,
 * Client shortcuts and Archived — and the rest of the shell by the native
 * semantics it already emits: the Location landmark, `main`, its `h1` and the
 * `summary` of each disclosure.
 *
 * One `Page` is built per document, so every lookup here reads the same tree,
 * and every lookup that needs a scope fails when the scope is missing rather
 * than searching the whole document.
 */
import assert from "node:assert/strict";
import {
  Page,
  attrOf,
  fragmentOf,
  readDisclosure,
  visibleText,
  type Disclosure,
  type PageElement,
} from "./page-reader.ts";

/** One shell link: its visible label, its decoded href and its current marker. */
export interface ShellLink {
  readonly label: string;
  readonly href: string;
  /** The exact `aria-current` value, or "" when the link is not current. */
  readonly current: string;
}

/** One Location entry: a linked ancestor, or a named place. */
export interface LocationEntry {
  readonly label: string;
  /** The anchor's href when the entry is a real link, otherwise undefined. */
  readonly href: string | undefined;
  /** The exact `aria-current` value, or "" when the entry is not current. */
  readonly current: string;
}

/** One presentation of the shared navigation: its titles and its landmarks' links. */
export interface ShellCopy {
  /** `rail` (the laptop sidebar) or `phone-menu` (the phone Menu). */
  readonly name: string;
  /** The container the copy lives in. */
  readonly scope: PageElement;
  /** The copy's visible `Workspace` title, read inside this copy alone. */
  readonly workspaceTitle: string;
  /** The copy's visible `Client shortcuts` title, read inside this copy alone. */
  readonly shortcutTitle: string;
  /** The element that draws the copy's workspace title, for scope checks. */
  readonly workspaceTitleElement: PageElement;
  /** The eight Workspace destinations, in document order. */
  readonly workspace: readonly ShellLink[];
  /** The separate Archived destination. */
  readonly archived: readonly ShellLink[];
  /** The active-client shortcuts, in stored order. */
  readonly shortcuts: readonly ShellLink[];
}

/**
 * One Location entry: its label and current marker, the decorative glyph it
 * draws (`grid` on the Workspace root) and the separator just before it, which
 * is `right` (a decorative chevron) for every entry but the first.
 */
export interface BreadcrumbEntry extends LocationEntry {
  /** The glyph this entry draws itself: `grid`, `right`, or "" for none. */
  readonly glyph: string;
  /** The separator drawn before this entry: `right` for every entry but the first. */
  readonly separator: string;
}

/** One disclosure of the shell: its summary, whether it is open, and its links. */
export interface ShellDisclosure {
  readonly element: PageElement;
  readonly disclosure: Disclosure;
  readonly links: readonly ShellLink[];
}

/** Every anchor in one scope, in document order, as a label and a destination. */
function linksOf(page: Page, scope: PageElement): ShellLink[] {
  return page.links(scope).map((anchor) => ({
    label: visibleText(anchor),
    href: anchor.href ?? "",
    current: attrOf(anchor, "aria-current"),
  }));
}

/** True when this element itself carries an attribute, whatever its value. */
function carries(element: PageElement, name: string): boolean {
  return element.attrs.some((entry) => entry.name === name);
}

/** The glyph an element draws itself, from the geometry of its own icon. */
function glyphOf(element: PageElement): string {
  if (element.outer.includes('<rect x="3" y="3"')) return "grid";
  if (element.outer.includes('d="m9 6 6 6-6 6"')) return "right";
  return "";
}

/** True when this element carries a class token. */
function hasClass(element: PageElement, token: string): boolean {
  return attrOf(element, "class").split(/\s+/).includes(token);
}

/**
 * The visible `nav-title` element a named navigation landmark is titled by:
 * either inside the landmark itself, or beside it as its previous sibling in
 * the same navigation copy.
 */
function titleOf(
  page: Page,
  nav: PageElement,
  name: string,
): { title: string; element: PageElement } {
  const inside = page
    .descendants(nav)
    .find((element) => element.tag === "div" && hasClass(element, "nav-title"));
  if (inside !== undefined) return { title: visibleText(inside), element: inside };
  const parent = nav.ancestors[nav.ancestors.length - 1];
  const siblings = parent === undefined ? [...page.elements] : [...parent.children];
  const index = siblings.findIndex((element) => element === nav);
  const before = index > 0 ? siblings[index - 1] : undefined;
  assert.ok(
    before !== undefined && before.tag === "div" && hasClass(before, "nav-title"),
    `the ${name} landmark carries its own visible title`,
  );
  return { title: visibleText(before), element: before };
}

/** The navigation landmarks with that accessible name inside one scope. */
function navsIn(page: Page, scope: PageElement, name: string): PageElement[] {
  return page
    .descendants(scope)
    .filter((element) => element.tag === "nav" && attrOf(element, "aria-label") === name);
}

/** The one navigation landmark with that accessible name inside one scope. */
function navIn(page: Page, scope: PageElement, name: string): PageElement {
  const navs = navsIn(page, scope, name);
  assert.equal(navs.length, 1, `the ${name} navigation landmark is inside the copy exactly once`);
  return navs[0];
}

/** Read one disclosure element, failing when it is not a native disclosure. */
function disclosureOf(page: Page, element: PageElement, where: string): Disclosure {
  const disclosure = readDisclosure(page, element);
  assert.ok(disclosure !== undefined, `${where} is a native disclosure`);
  return disclosure;
}

/** One rendered shell document, read by its landmarks and native semantics. */
export class ShellPage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** The container of one navigation copy; a missing copy fails here. */
  scope(name: "rail" | "phone-menu"): PageElement {
    const scopes = this.page.having("data-shell", name);
    assert.equal(scopes.length, 1, `the document carries one ${name} navigation copy`);
    return scopes[0];
  }

  /** One presentation of the shared navigation, read by its three landmarks. */
  copy(name: "rail" | "phone-menu"): ShellCopy {
    const scope = this.scope(name);
    const primary = navIn(this.page, scope, "Primary");
    const shortcuts = navsIn(this.page, scope, "Client shortcuts");
    const title = titleOf(this.page, primary, "Primary");
    return {
      name,
      scope,
      workspaceTitle: title.title,
      workspaceTitleElement: title.element,
      // A workspace with no active client emits no shortcuts landmark at all.
      shortcutTitle:
        shortcuts.length === 0 ? "" : titleOf(this.page, shortcuts[0], "Client shortcuts").title,
      workspace: linksOf(this.page, primary),
      archived: linksOf(this.page, navIn(this.page, scope, "Archived")),
      shortcuts: shortcuts.flatMap((nav) => linksOf(this.page, nav)),
    };
  }

  /** Both presentations, the rail first; each reads only its own copy. */
  copies(): ShellCopy[] {
    return [this.copy("rail"), this.copy("phone-menu")];
  }

  /** Both copies' Workspace destinations, as the two ordered link lists. */
  workspaceLinks(): ShellLink[][] {
    return this.copies().map((copy) => [...copy.workspace]);
  }

  /** The current Workspace destination's href in both copies ("" when none). */
  currentWorkspaces(): string[] {
    return this.copies().map(
      (copy) => copy.workspace.find((link) => link.current === "page")?.href ?? "",
    );
  }

  /** The current client shortcut's href in both copies ("" when none). */
  currentShortcuts(): string[] {
    return this.copies().map(
      (copy) => copy.shortcuts.find((link) => link.current === "location")?.href ?? "",
    );
  }

  /** Both copies' Archived destinations. */
  archivedLinks(): ShellLink[][] {
    return this.copies().map((copy) => [...copy.archived]);
  }

  /** Both copies' client shortcuts. */
  shortcutLinks(): ShellLink[][] {
    return this.copies().map((copy) => [...copy.shortcuts]);
  }

  /** How many Client shortcuts landmarks the document carries. */
  shortcutLandmarkCount(): number {
    return this.page.elements.filter(
      (element) => element.tag === "nav" && attrOf(element, "aria-label") === "Client shortcuts",
    ).length;
  }

/**
 * The entries of the one Location landmark, in order, with their decorative
 * glyphs and the separators drawn between them: a linked ancestor keeps its
 * own href, a named place reads its own text and current marker, and the
 * right chevrons before each later entry are read too rather than skipped.
 *
 * The Location fragment is the phone Menu's first row and, at 901 px, the top
 * bar's own row, so a reader can scope it to either presentation: the phone
 * Menu's contents or the desktop masthead outside the Menu.
 */
  breadcrumb(where: "masthead" | "menu" = "masthead"): BreadcrumbEntry[] {
    const navs = this.locationLandmarks(where);
    assert.equal(navs.length, 1, "the top bar carries one Location landmark");
    return this.page
      .descendants(navs[0])
      .filter((element) => element.tag === "li")
      .map((entry) => {
        const hidden = carries(entry, "aria-hidden");
        const anchor = this.page.descendants(entry).find((child) => child.tag === "a");
        const name = anchor ?? this.page.descendants(entry).find((child) => child.tag === "span");
        return {
          label: hidden ? "" : visibleText(name ?? entry),
          href: hidden ? undefined : anchor?.href,
          current: hidden ? "" : attrOf(name, "aria-current"),
          glyph: glyphOf(entry),
          separator: hidden ? "right" : "",
        };
      });
  }

  /**
   * The Location landmarks of one presentation: inside the phone Menu's own
   * scope, or in the masthead outside that scope.
   */
  private locationLandmarks(where: "masthead" | "menu"): PageElement[] {
    const navs = this.page
      .withAttr("aria-label")
      .filter((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Location");
    if (where === "menu") {
      const menu = this.scope("phone-menu");
      return navs.filter((nav) => nav.ancestors.includes(menu));
    }
    // The desktop reading is the top bar's own Location: the landmark inside
    // the masthead but outside the phone Menu, which is a desktop-only
    // sibling of that Menu and the row the 901 px bar reads.
    const masthead = this.masthead();
    const menu = this.scope("phone-menu");
    return navs.filter((nav) => nav.ancestors.includes(masthead) && !nav.ancestors.includes(menu));
  }

  /**
   * The one Location landmark's named entries, in order, without its
   * decorative separators: a linked ancestor keeps its own href, a named place
   * reads its own text and current marker.
   */
  location(where: "masthead" | "menu" = "masthead"): LocationEntry[] {
    return this.breadcrumb(where).filter((entry) => entry.separator === "");
  }

  /** The Location entries' visible titles, in order, separators omitted. */
  locationTitles(where: "masthead" | "menu" = "masthead"): string[] {
    return this.location(where).map((entry) => entry.label);
  }

  /** The Location entry labels, in order. */
  locationLabels(where: "masthead" | "menu" = "masthead"): string[] {
    return this.location(where).map((entry) => entry.label);
  }

  /** The Location's current place's label ("" when nothing is current). */
  currentPlace(where: "masthead" | "menu" = "masthead"): string {
    return this.location(where).find((entry) => entry.current === "page")?.label ?? "";
  }

  /** The Location's linked entries, in order: the real ancestors. */
  ancestry(where: "masthead" | "menu" = "masthead"): { label: string; href: string }[] {
    return this.location(where).flatMap((entry) =>
      entry.href === undefined ? [] : [{ label: entry.label, href: entry.href }],
    );
  }

  /** The one main landmark. */
  main(): PageElement {
    const mains = this.page.elements.filter((element) => element.tag === "main");
    assert.equal(mains.length, 1, "the document has one main landmark");
    const main = mains[0];
    assert.equal(main.id, "main", "the main landmark is the skip link's own target");
    return main;
  }

  /** The text of every `h1` inside the main landmark, in order. */
  headings(): string[] {
    return this.page
      .descendants(this.main())
      .filter((element) => element.tag === "h1")
      .map((element) => visibleText(element));
  }

  /** The skip link and the element its own fragment resolves to in this document. */
  skipLink(): { label: string; href: string; target: PageElement | undefined } {
    // The skip link is the first thing in the document and names its own job in
    // visible text; its own fragment is then resolved in this same document.
    const skip = this.page.elements.filter(
      (element) => element.tag === "a" && visibleText(element) === "Skip to main content",
    );
    assert.equal(skip.length, 1, "the document carries one skip link");
    const href = skip[0].href ?? "";
    return { label: visibleText(skip[0]), href, target: this.page.byId(fragmentOf(href)) };
  }

  /** The first disclosure whose own accessible name reads exactly that. */
  disclosure(summary: string): ShellDisclosure {
    const matches = this.page.elements.filter(
      (element) =>
        element.tag === "details" &&
        disclosureOf(this.page, element, "a details element").name === summary,
    );
    assert.equal(matches.length, 1, `the shell carries one ${summary} disclosure`);
    return {
      element: matches[0],
      disclosure: disclosureOf(this.page, matches[0], "the disclosure"),
      links: linksOf(this.page, matches[0]),
    };
  }

  /** The closed-on-arrival New record disclosure and its four creation links. */
  newRecord(): ShellDisclosure {
    return this.disclosure("New record");
  }

  /**
   * The one `h1` of the whole document, when the page has exactly one, with the
   * main landmark it sits inside. A page that emits a second title fails here.
   */
  soleHeading(): { heading: PageElement; main: PageElement } {
    const headings = this.page.elements.filter((element) => element.tag === "h1");
    assert.equal(headings.length, 1, "the document carries one visible page title");
    const main = this.main();
    assert.ok(
      headings[0].ancestors.some((ancestor) => ancestor.tag === "main" && ancestor.id === main.id),
      "the one visible page title sits inside the main landmark",
    );
    return { heading: headings[0], main };
  }

  /**
   * The two product wordmarks the shell shows, in document order: the rail's
   * own home link and the phone bar's, each found by its own branded home link
   * and naming the product in visible text.
   */
  productLinks(): { label: string; href: string }[] {
    return [this.brandIn(this.copy("rail").scope), this.brandIn(this.masthead())].flatMap((anchor) =>
      anchor === undefined
        ? []
        : [{ label: visibleText(anchor), href: anchor.href ?? "" }],
    );
  }

  /** The one top bar of the document. */
  masthead(): PageElement {
    const headers = this.page.elements.filter((element) => element.tag === "header" && hasClass(element, "masthead"));
    assert.equal(headers.length, 1, "the document carries one top bar");
    return headers[0];
  }

  /** A presentation's own branded home link: the one anchor carrying `brand`. */
  private brandIn(scope: PageElement): PageElement | undefined {
    return this.page
      .descendants(scope)
      .find((element) => element.tag === "a" && element.href === "/" && hasClass(element, "brand"));
  }

  /** The phone bar's wordmark home link, read by its own branded home link. */
  topBrand(): { label: string; href: string; element: PageElement } {
    const anchor = this.brandIn(this.masthead());
    assert.ok(anchor !== undefined, "the top bar carries its own branded home link");
    return { label: visibleText(anchor), href: anchor.href ?? "", element: anchor };
  }

  /**
   * The closed phone bar's reachable controls, in DOM order, as the three names
   * a person hears: `Menu`, the wordmark's own label and `New record`.
   */
  barControls(): { name: string; element: PageElement }[] {
    const menu = this.menu();
    return [
      { name: menu.disclosure.name, element: menu.element },
      { name: this.topBrand().label, element: this.topBrand().element },
      { name: this.newRecord().disclosure.name, element: this.newRecord().element },
    ].sort((a, b) => this.page.elements.indexOf(a.element) - this.page.elements.indexOf(b.element));
  }

  /** The phone Menu disclosure and the navigation it holds, read from its scope. */
  menu(): ShellDisclosure {
    return this.disclosure("Menu");
  }
}

/** Read one rendered shell document. */
export function readShell(html: string): ShellPage {
  return new ShellPage(html);
}

/**
 * The one main landmark of any rendered document, bare or wrapped, and the
 * headings inside it. A bare document carries no navigation copies, so it is
 * read by its native `main` and `h1` alone rather than through a shell.
 */
export function readMain(html: string): { main: PageElement; headings: string[] } {
  const page = new Page(html);
  const mains = page.elements.filter((element) => element.tag === "main");
  assert.ok(mains.length >= 1, "the document has a main landmark");
  return {
    main: mains[0],
    headings: page
      .descendants(mains[0])
      .filter((element) => element.tag === "h1")
      .map((element) => visibleText(element)),
  };
}
