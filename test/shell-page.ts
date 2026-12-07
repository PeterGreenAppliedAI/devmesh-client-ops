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

/** One presentation of the shared navigation: its three landmarks' links. */
export interface ShellCopy {
  /** `rail` (the laptop sidebar) or `phone-menu` (the phone Menu). */
  readonly name: string;
  /** The container the copy lives in. */
  readonly scope: PageElement;
  /** The eight Workspace destinations, in document order. */
  readonly workspace: readonly ShellLink[];
  /** The separate Archived destination. */
  readonly archived: readonly ShellLink[];
  /** The active-client shortcuts, in stored order. */
  readonly shortcuts: readonly ShellLink[];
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
    return {
      name,
      scope,
      workspace: linksOf(this.page, navIn(this.page, scope, "Primary")),
      archived: linksOf(this.page, navIn(this.page, scope, "Archived")),
      // A workspace with no active client emits no shortcuts landmark at all.
      shortcuts: navsIn(this.page, scope, "Client shortcuts").flatMap((nav) => linksOf(this.page, nav)),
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
   * The entries of the one Location landmark, in order, without its decorative
   * separators: a linked ancestor keeps its own href, a named place reads its
   * own text and current marker.
   */
  location(): LocationEntry[] {
    const navs = this.page
      .withAttr("aria-label")
      .filter((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Location");
    assert.equal(navs.length, 1, "the top bar carries one Location landmark");
    return this.page
      .descendants(navs[0])
      .filter((element) => element.tag === "li" && !carries(element, "aria-hidden"))
      .map((entry) => {
        const anchor = this.page.descendants(entry).find((child) => child.tag === "a");
        if (anchor !== undefined) {
          return {
            label: visibleText(anchor),
            href: anchor.href,
            current: attrOf(anchor, "aria-current"),
          };
        }
        const span = this.page.descendants(entry).find((child) => child.tag === "span");
        return {
          label: visibleText(span ?? entry),
          href: undefined,
          current: attrOf(span, "aria-current"),
        };
      });
  }

  /** The Location entry labels, in order. */
  locationLabels(): string[] {
    return this.location().map((entry) => entry.label);
  }

  /** The Location's current place's label ("" when nothing is current). */
  currentPlace(): string {
    return this.location().find((entry) => entry.current === "page")?.label ?? "";
  }

  /** The Location's linked entries, in order: the real ancestors. */
  ancestry(): { label: string; href: string }[] {
    return this.location().flatMap((entry) =>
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

  /** The first disclosure whose own summary reads exactly that text. */
  disclosure(summary: string): ShellDisclosure {
    const matches = this.page.elements.filter(
      (element) =>
        element.tag === "details" &&
        disclosureOf(this.page, element, "a details element").summary === summary,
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
   * The two product wordmarks the shell shows, in document order: the rail's
   * own home link and the top bar's, each naming the product in visible text.
   */
  productLinks(): { label: string; href: string }[] {
    const rail = this.page.descendants(this.copy("rail").scope).find((element) => element.tag === "a");
    const masthead = this.page.elements.find((element) => element.tag === "header");
    const top = masthead === undefined
      ? undefined
      : this.page.descendants(masthead).find((element) => element.tag === "a");
    return [rail, top].flatMap((anchor) =>
      anchor === undefined
        ? []
        : [{ label: visibleText(anchor), href: anchor.href ?? "" }],
    );
  }

  /** The phone Menu disclosure and the navigation it holds, read from its scope. */
  menu(): ShellDisclosure {
    const element = this.scope("phone-menu");
    return {
      element,
      disclosure: disclosureOf(this.page, element, "the phone Menu"),
      links: linksOf(this.page, element),
    };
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
