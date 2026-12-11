/**
 * Reading a rendered page the way a person does: by the elements it shows,
 * their text, their destinations and their order.
 *
 * A test that pins markup fails whenever the page is restyled, and it cannot
 * tell a missing row from a changed class. This module parses a document into
 * an element tree once -- with each element's tag, its attributes, the text it
 * contains and the elements around it -- so an assertion can name a record by
 * its stored id, read the words in its own row and follow its own links.
 *
 * It is dependency-free and test-only: the application emits a small, regular
 * subset of HTML, so a stack scanner over start tags, end tags and text nodes
 * reads it faithfully. Attribute values are decoded, so a stored name carrying
 * `&amp;` reads back as `&`; the raw markup stays available through `outer`
 * when a test needs to check escaping itself.
 */

/** One attribute as written, with its value decoded. */
export interface PageAttr {
  readonly name: string;
  readonly value: string;
}

/** One element of a parsed document. */
export interface PageElement {
  readonly tag: string;
  /** Every attribute on the start tag, in document order, values decoded. */
  readonly attrs: readonly PageAttr[];
  /** The decoded href, or undefined when the element carries none. */
  readonly href: string | undefined;
  /** The decoded id, or undefined. */
  readonly id: string | undefined;
  /** The open elements around this one, outermost first. */
  readonly ancestors: readonly PageElement[];
  /** Every text node inside this element, in document order, decoded, joined and whitespace-collapsed. */
  readonly text: string;
  /** Every descendant element, in document order. */
  readonly children: readonly PageElement[];
  /** The element's own raw markup, start tag through end tag. */
  readonly outer: string;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/** The five characters `escapeHtml` writes, decoded back to their source. */
const ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
});

/** Decode the entities the renderer writes; unknown forms stay as written. */
export function decodeText(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => ENTITIES[match] ?? match);
}

const TOKEN =
  /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

interface MutableElement {
  tag: string;
  attrs: PageAttr[];
  href: string | undefined;
  id: string | undefined;
  ancestors: MutableElement[];
  text: string[];
  children: MutableElement[];
  outerStart: number;
  outerEnd: number;
}

function attrsOf(source: string): PageAttr[] {
  const attrs: PageAttr[] = [];
  for (const match of source.matchAll(ATTR)) {
    const raw = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.push({ name: (match[1] ?? "").toLowerCase(), value: decodeText(raw) });
  }
  return attrs;
}

function attr(element: { attrs: readonly PageAttr[] }, name: string): string | undefined {
  return element.attrs.find((entry) => entry.name === name)?.value;
}

interface Built extends PageElement {
  children: PageElement[];
}

function finish(element: MutableElement, html: string, ancestors: PageElement[]): Built {
  return {
    tag: element.tag,
    attrs: element.attrs,
    href: element.href,
    id: element.id,
    ancestors,
    text: element.text.join("").replace(/\s+/g, " ").trim(),
    children: [],
    outer: html.slice(element.outerStart, element.outerEnd),
  };
}

/**
 * Every element of a document, in document order, each carrying its parentage,
 * its decoded text and its own raw markup.
 */
export function parsePage(html: string): PageElement[] {
  const open: MutableElement[] = [];
  const all: MutableElement[] = [];
  const closedAt = new Map<MutableElement, number>();
  let textAt = 0;

  const flushText = (end: number) => {
    if (end <= textAt) return;
    const raw = html.slice(textAt, end);
    textAt = end;
    // Whitespace-only nodes are kept: the space between two inline elements is
    // what keeps their words apart. Runs of whitespace collapse once the text
    // has been joined, in `finish`.
    for (const element of open) element.text.push(decodeText(raw));
  };

  for (const match of html.matchAll(TOKEN)) {
    const at = match.index ?? 0;
    if (at < textAt) continue;
    flushText(at);
    const tag = (match[2] ?? "").toLowerCase();
    const startTagEnd = at + match[0].length;
    textAt = startTagEnd;
    if (match[1] === "/") {
      // Pop through the matching start tag, tolerating a page that leaves one
      // open: the closed element and everything opened after it end here.
      let index = open.length - 1;
      while (index >= 0 && open[index].tag !== tag) index -= 1;
      if (index >= 0) {
        for (const element of open.splice(index, open.length - index)) {
          closedAt.set(element, startTagEnd);
        }
      }
      continue;
    }
    const attrs = attrsOf(match[3] ?? "");
    const element: MutableElement = {
      tag,
      attrs,
      href: attr({ attrs }, "href"),
      id: attr({ attrs }, "id"),
      ancestors: [...open],
      text: [],
      children: [],
      outerStart: at,
      outerEnd: startTagEnd,
    };
    for (const parent of open) parent.children.push(element);
    open.push(element);
    all.push(element);
    // A start tag that closes itself (`<path ... />`, as SVG writes it) has no
    // end tag: it ends where its own start tag ends, so it must not stay open
    // and swallow the elements that follow it.
    if (VOID_TAGS.has(tag) || match[4] === "/") {
      open.pop();
      closedAt.set(element, startTagEnd);
    }
  }
  for (const element of open) closedAt.set(element, html.length);

  // A parent always opens before its children, so one pass in document order
  // has every ancestor and every already-built sibling available.
  const done = new Map<MutableElement, Built>();
  for (const element of all) {
    element.outerEnd = closedAt.get(element) ?? html.length;
    const ancestors = element.ancestors
      .map((parent) => done.get(parent))
      .filter((parent): parent is Built => parent !== undefined);
    const built = finish(element, html, ancestors);
    done.set(element, built);
    const parent = element.ancestors[element.ancestors.length - 1];
    if (parent !== undefined) done.get(parent)?.children.push(built);
  }
  return all.map((element) => done.get(element) as PageElement);
}

/** One parsed document: its elements in order, plus the lookups tests repeat. */
export class Page {
  readonly html: string;
  readonly elements: readonly PageElement[];

  constructor(html: string) {
    this.html = html;
    this.elements = parsePage(html);
  }

  /** Every element carrying that attribute, in document order. */
  withAttr(name: string): PageElement[] {
    return this.elements.filter((element) => attr(element, name) !== undefined);
  }

  /** Every element whose attribute `name` has that exact value, in order. */
  having(name: string, value: string): PageElement[] {
    return this.elements.filter((element) => attr(element, name) === value);
  }

  /** The element carrying that id. */
  byId(id: string): PageElement | undefined {
    return this.elements.find((element) => element.id === id);
  }

  /** The element carrying an id built from a prefix and a stored id. */
  byRecordId(prefix: string, id: string): PageElement | undefined {
    return this.byId(`${prefix}${id}`);
  }

  /** Every descendant element of the scope, in document order. */
  descendants(scope: PageElement | undefined): PageElement[] {
    if (scope === undefined) return [];
    return scope.children.flatMap((child) => [child, ...this.descendants(child)]);
  }

  /** Every element inside the scope carrying that attribute, in order. */
  within(scope: PageElement | undefined, name: string): PageElement[] {
    return this.descendants(scope).filter((element) => attr(element, name) !== undefined);
  }

  /** The first element carrying `name` inside the scope, or undefined. */
  first(scope: PageElement | undefined, name: string): PageElement | undefined {
    return this.within(scope, name)[0];
  }

  /** Every anchor inside the scope, or the whole document for no scope. */
  links(scope: PageElement | undefined): PageElement[] {
    const pool = scope === undefined ? this.elements : this.descendants(scope);
    return pool.filter((element) => element.tag === "a");
  }

  /** True when this element or one of its ancestors carries that attribute. */
  inside(element: PageElement, name: string): boolean {
    return [element, ...element.ancestors].some((entry) => attr(entry, name) !== undefined);
  }

  /** Every anchor with that href, in document order. */
  withHref(href: string): PageElement[] {
    return this.elements.filter((element) => element.tag === "a" && element.href === href);
  }

  /** Every `time` element's `datetime`, in document order. */
  times(): string[] {
    return this.elements
      .filter((element) => element.tag === "time")
      .map((element) => attr(element, "datetime") ?? "");
  }
}

/**
 * One disclosure: the native `details` element's summary and whether it is
 * open, plus the rows it holds. Its contents are hidden until the element is
 * open, so a reader asks which rows are shown and which are merely disclosed
 * rather than counting every row it finds.
 */
export interface Disclosure {
  /** The summary's own visible text, such as `1 earlier event`. */
  readonly summary: string;
  /** The summary's accessible name: its `aria-label` when it carries one, otherwise its visible text. */
  readonly name: string;
  /** True when the element carries `open`; a closed disclosure shows no rows. */
  readonly open: boolean;
  /** Every row inside the element, in document order. */
  readonly rows: readonly PageElement[];
}

/** Read one disclosure element's summary, its accessible name, open state and rows. */
export function readDisclosure(page: Page, element: PageElement | undefined): Disclosure | undefined {
  if (element === undefined) return undefined;
  const summary = page.descendants(element).find((child) => child.tag === "summary");
  const visible = visibleText(summary);
  const label = attrOf(summary, "aria-label");
  return {
    summary: visible,
    name: label === "" ? visible : label,
    open: element.attrs.some((entry) => entry.name === "open"),
    rows: page.within(element, "data-row"),
  };
}

/** True for an element that prints no words: a graphic or anything marked aria-hidden. */
function isGraphic(element: PageElement): boolean {
  return element.tag === "svg" || attr(element, "aria-hidden") !== undefined;
}

/** The decorative graphics a single link prints before and after its readable label. */
export interface LinkGraphics {
  /** The link's own readable label. */
  readonly label: string;
  /** Where the link goes. */
  readonly href: string;
  /** How many decorative graphics precede the label. */
  readonly before: number;
  /** How many decorative graphics follow the label. */
  readonly after: number;
}

/**
 * Read one anchor's label and the decorative graphics on either side of it. The
 * label is the anchor's first non-graphic child that prints words; graphics
 * before and after it are counted separately, so a link whose glyph and label
 * are its own contents reads back with one graphic on each side.
 */
export function graphicsAround(element: PageElement): LinkGraphics {
  const at = element.children.findIndex((child) => !isGraphic(child) && visibleText(child) !== "");
  const children = element.children;
  return {
    label: visibleText(element),
    href: element.href ?? "",
    before: at < 0 ? 0 : children.slice(0, at).filter(isGraphic).length,
    after: at < 0 ? 0 : children.slice(at + 1).filter(isGraphic).length,
  };
}

/**
 * One element's text as assistive technology reads it: the same words as
 * `visibleText`, with every `aria-hidden` subtree and every `svg` left out. A
 * decorative glyph or an avatar's initials beside a name print nothing a reader
 * announces, so a cell's own words are read here rather than in the raw tree.
 */
export function spokenText(element: PageElement | undefined): string {
  if (element === undefined) return "";
  const markup = element.outer;
  const open = markup.indexOf(">");
  const close = markup.lastIndexOf("</");
  if (open < 0 || close <= open) return "";
  const inner = markup.slice(open + 1, close);
  const words: string[] = [];
  // One flag per open element inside this one, so a hidden subtree contributes
  // its own words to nobody while a sibling after it still reads.
  const shown: boolean[] = [];
  const hidden = (): boolean => shown.some((one) => !one);
  let at = 0; // End of the markup already consumed.
  let text = 0; // Start of the text run still to be read.
  for (const match of inner.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    text = index + match[0].length;
    if (index > at && !hidden()) words.push(decodeText(inner.slice(at, index)));
    at = text;
    const tag = (match[2] ?? "").toLowerCase();
    if (match[1] === "/") {
      shown.pop();
      continue;
    }
    const attrs = attrsOf(match[3] ?? "");
    const selfClosing = VOID_TAGS.has(tag) || match[4] === "/";
    if (selfClosing) {
      if (!hidden()) {
        const label = attr({ attrs }, "aria-label");
        if (label !== undefined && tag !== "svg") words.push(decodeText(label));
      }
      continue;
    }
    shown.push(!hidden() && tag !== "svg" && attr({ attrs }, "aria-hidden") !== "true");
  }
  if (text < inner.length && !hidden()) words.push(decodeText(inner.slice(text)));
  return words.join(" ").replace(/\s+/g, " ").trim();
}

/** One element's visible text, trimmed, with runs of whitespace collapsed. */
export function visibleText(element: PageElement | undefined): string {
  if (element === undefined) return "";
  return element.text.replace(/\s+/g, " ").trim();
}

/**
 * The named decorative glyph drawn inside one scope, read from the element the
 * renderer marked with `data-icon` around the graphic it actually emitted. The
 * name comes back exactly as the page wrote it, so a test compares the glyph
 * that was drawn rather than one inferred from the word beside it. "" when the
 * scope draws no marked glyph.
 */
export function glyphIn(scope: PageElement | undefined): string {
  if (scope === undefined) return "";
  const found = scope.children
    .filter((child) => attr(child, "data-icon") !== undefined)
    .find((child) => child.children.some((one) => one.tag === "svg"));
  return found === undefined ? "" : attr(found, "data-icon") ?? "";
}

/**
 * One element's text exactly as served: its own markup's text nodes, decoded
 * once, with every run of whitespace kept. The reader's `text` collapses
 * whitespace for readable sentences, which is right for a label but wrong for a
 * filename, excerpt or quotation: those must read back byte for byte, so the
 * exact accessor takes the raw markup instead.
 */
export function exactText(element: PageElement | undefined): string {
  if (element === undefined) return "";
  const open = element.outer.indexOf(">");
  const close = element.outer.lastIndexOf("</");
  const raw = open < 0 || close <= open ? "" : element.outer.slice(open + 1, close);
  return decodeText(raw.replace(/<[^>]*>/g, ""));
}

/** One attribute of an element, decoded, or "" when it carries none. */
export function attrOf(element: PageElement | undefined, name: string): string {
  return element === undefined ? "" : attr(element, name) ?? "";
}

/**
 * The fragment an href names, or "" for a plain path. A card's href is a
 * fragment link the page resolves inside the same document, so a test follows
 * it by looking that target element up in the same document.
 */
export function fragmentOf(href: string | undefined): string {
  if (href === undefined) return "";
  const at = href.indexOf("#");
  return at < 0 ? "" : href.slice(at + 1);
}

/**
 * One choice of a native radio group: the visible label a person reads, the
 * value the radio submits, whether it is the checked choice and the panel ids
 * its `aria-controls` names.
 */
export interface RadioChoice {
  readonly label: string;
  readonly value: string;
  readonly checked: boolean;
  readonly controls: readonly string[];
  readonly id: string;
}

/** One named radio group: its legend, its radios in order and the chosen value. */
export interface RadioGroup {
  readonly legend: string;
  readonly name: string;
  readonly choices: readonly RadioChoice[];
  /** The value of the checked choice, or "" when none is checked. */
  readonly selected: string;
}

/**
 * Read the named radio group a person meets on a page: its visible legend, one
 * choice per radio with the label beside it, and which choice is checked. A
 * group is found by its legend element, so a page with two groups reads each of
 * them by its own words rather than by position.
 */
export function readRadioGroup(page: Page, legend: string): RadioGroup | undefined {
  for (const fieldset of page.elements.filter((element) => element.tag === "fieldset")) {
    const legendElement = page.descendants(fieldset).find((child) => child.tag === "legend");
    if (visibleText(legendElement) !== legend) continue;
    const radios = page
      .descendants(fieldset)
      .filter((child) => child.tag === "input" && attrOf(child, "type") === "radio");
    if (radios.length === 0) continue;
    const choices = radios.map((radio) => {
      const label = radio.ancestors.find((one) => one.tag === "label");
      return {
        label: visibleText(label),
        value: attrOf(radio, "value"),
        checked: radio.attrs.some((entry) => entry.name === "checked"),
        controls: attrOf(radio, "aria-controls").split(/\s+/).filter((one) => one !== ""),
        id: attrOf(radio, "id"),
      };
    });
    return {
      legend,
      name: attrOf(radios[0], "name"),
      choices,
      selected: choices.find((choice) => choice.checked)?.value ?? "",
    };
  }
  return undefined;
}

/**
 * The panels one radio group controls, in the group's own choice order: the
 * element each `aria-controls` id names, or undefined when a page names no such
 * element. A group whose controls resolve to no element controls nothing.
 */
export function controlledPanels(page: Page, group: RadioGroup): readonly PageElement[] {
  return group.choices.flatMap((choice) => choice.controls.map((id) => page.byId(id)).filter(isElement));
}

function isElement(element: PageElement | undefined): element is PageElement {
  return element !== undefined;
}
