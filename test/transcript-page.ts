/**
 * Reading the two transcript-specific documents the way a person does: the
 * import result page a committed submission answers with, and a source's
 * passages page with its bookmark rows and its pager.
 *
 * Both are read from the markers the renderers already carry where they
 * compose each part, never from a class name or a page position:
 * `data-result-line` names each result line (its `<p>` holding the dated
 * meeting link, the stored project, the explanation and the canonical
 * meeting), `data-result-conflict` marks one ordered conflict entry,
 * `data-passage-row` marks each quotation row with the anchor the row's `id`
 * already carries, `data-passage-*` name that row's own displayed fields and
 * `data-passages-pager` with its `prev`/`next` relations give the pager. A
 * restyle reads the same; a lost part fails the assertion that wanted it.
 *
 * Every displayed value is read as served: filenames, excerpts, quotes and
 * ranges are decoded exactly once by `exactText`, which keeps whitespace
 * instead of collapsing it, so a quote reads back byte for byte while its
 * markup stays available through `outer` when an escaping check needs it.
 */
import assert from "node:assert/strict";
import { attrOf, exactText, Page, visibleText, type PageElement } from "./page-reader.ts";
import { readForm, type FormPage } from "./form-page.ts";
import { effectiveCss, frameOf } from "./style-rules.ts";

// The exact, whitespace-preserving text accessor lives with the reader so every
// document reader shares one spelling of it; re-exported here for the callers
// that already read transcript documents.
export { exactText };

/** One line of an import result: its label, its visible words and its own markup. */
export interface ResultLine {
  readonly label: string;
  readonly text: string;
  readonly outer: string;
}

/** One conflict entry: its field, the submitted value and the kept value. */
export interface ResultConflict {
  /** The stored field's readable name, such as `Title` or `Date`. */
  readonly field: string;
  /** The words the entry shows, in document order. */
  readonly text: string;
  /** The value the submission supplied, read from the entry's own sentence. */
  readonly submitted: string;
  /** The stored value the meeting kept. */
  readonly kept: string;
  /** Every `time` element's `datetime` in the entry, in document order. */
  readonly datetimes: readonly string[];
  /** Every anchor in the entry, in document order: label and destination. */
  readonly links: readonly { readonly label: string; readonly href: string }[];
}

/** One anchor as the result page shows it. */
export interface ResultLink {
  readonly label: string;
  readonly href: string;
}

/** One rendered transcript document: a result page or a passages page. */
export class TranscriptPage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  // -------------------------------------------------------------------------
  // The import result page
  // -------------------------------------------------------------------------

  /** The result's onward actions: the links of its `Where to go next` panel. */
  onwardLinks(): ResultLink[] {
    const main = this.page.elements.find((element) => element.tag === "main");
    const sections = this.page
      .descendants(main)
      .filter((element) => element.tag === "section")
      .filter((section) =>
        visibleText(this.page.descendants(section).find((child) => child.tag === "h2")) === "Where to go next",
      );
    return sections.flatMap((section) =>
      this.page.links(section).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" })),
    );
  }

  /**
   * Every result line, in document order, labelled by the marker the renderer
   * puts on it: `meeting`, `project`, `explanation`, `canonical`.
   */
  resultLines(): ResultLine[] {
    return this.page.withAttr("data-result-line").map((element) => ({
      label: attrOf(element, "data-result-line"),
      text: visibleText(element),
      outer: element.outer,
    }));
  }

  /** One result line by its label, or undefined when the page shows none. */
  resultLine(label: string): ResultLine | undefined {
    const found = this.resultLines().filter((line) => line.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /**
   * The dated meeting link of the result's `Meeting` line: the anchor's own
   * destination, its visible title and its stored date from the `time`
   * element's `datetime`. A result page always names the meeting it committed.
   */
  meeting(): { readonly title: string; readonly href: string; readonly datetime: string; readonly text: string } {
    const scope = this.lineElement("meeting");
    const links = this.page.links(scope);
    assert.equal(links.length, 1, "the Meeting line carries one dated meeting link");
    const link = links[0];
    const time = this.page.descendants(link).find((element) => element.tag === "time");
    const label = visibleText(link);
    const at = label.indexOf(" — ");
    return {
      title: at < 0 ? label : label.slice(at + 3),
      href: link.href ?? "",
      datetime: attrOf(time, "datetime"),
      text: label,
    };
  }

  /** The element carrying one result-line marker; a page without it fails here. */
  private lineElement(label: string): PageElement {
    const found = this.page.having("data-result-line", label);
    assert.equal(found.length, 1, `the result shows one ${label} line`);
    return found[0];
  }

  /** The stored project the result names, as its own visible value, or "". */
  projectValue(): string {
    const line = this.resultLine("project");
    if (line === undefined) return "";
    const prefix = "Project:";
    return line.text.startsWith(prefix) ? line.text.slice(prefix.length).trim() : line.text;
  }

  /** The stored project's own link, or undefined when the result keeps none. */
  projectLink(): ResultLink | undefined {
    const scope = this.page.having("data-result-line", "project")[0];
    const links = this.page.links(scope);
    return links.length === 1
      ? { label: visibleText(links[0]), href: links[0].href ?? "" }
      : undefined;
  }

  /** The result's explanation sentence, or "" when the commit needed none. */
  explanation(): string {
    return this.resultLine("explanation")?.text ?? "";
  }

  /** The canonical meeting's own onward link, or undefined when none is named. */
  canonicalLink(): ResultLink | undefined {
    const scope = this.page.having("data-result-line", "canonical")[0];
    const links = this.page.links(scope);
    return links.length === 1
      ? { label: visibleText(links[0]), href: links[0].href ?? "" }
      : undefined;
  }

  /**
   * Every conflict entry, in the order the result reports them. Each entry is
   * one labelled row: the field's own label beside the two separately marked
   * values, so the submitted and the kept value are read from their own
   * elements rather than from one sentence.
   */
  conflicts(): ResultConflict[] {
    const style = servedStyles(this.page.html);
    return this.page.withAttr("data-result-conflict").map((entry) => {
      const field = visibleText(this.page.descendants(entry).find((child) => child.tag === "dt"));
      const submittedElement = this.page.first(entry, "data-conflict-submitted");
      const keptElement = this.page.first(entry, "data-conflict-kept");
      assert.notEqual(submittedElement, undefined, `the ${field} conflict marks its submitted value`);
      assert.notEqual(keptElement, undefined, `the ${field} conflict marks its kept value`);
      if (submittedElement === undefined || keptElement === undefined) {
        throw new Error(`the ${field} conflict marks both of its values`);
      }
      return {
        field,
        text: visibleText(entry),
        submitted: displayedValue(submittedElement, "submitted ", style, `${field} submitted`),
        kept: displayedValue(keptElement, "kept ", style, `${field} kept`),
        datetimes: this.page
          .descendants(entry)
          .filter((element) => element.tag === "time")
          .map((element) => attrOf(element, "datetime")),
        links: this.page.links(entry).map((anchor) => ({
          label: visibleText(anchor),
          href: anchor.href ?? "",
        })),
      };
    });
  }

  /** The conflict entry for one field, or undefined when the result reports none. */
  conflict(field: string): ResultConflict | undefined {
    const found = this.conflicts().filter((entry) => entry.field === field);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one multipart import form the page serves, read through the form reader. */
  importForm(): FormPage {
    return readForm(this.page);
  }

  // -------------------------------------------------------------------------
  // The passages page
  // -------------------------------------------------------------------------

  /** The source line's displayed filename, format label and short format code. */
  source(): { readonly filename: string; readonly format: string; readonly formatLabel: string } {
    const line = this.page.withAttr("data-passages-source")[0];
    assert.notEqual(line, undefined, "the passages page names its source");
    return {
      filename: exactText(this.page.first(line, "data-source-filename")),
      format: exactText(this.page.first(line, "data-source-format")),
      formatLabel: exactText(this.page.first(line, "data-source-format-label")),
    };
  }

  /** The passages page's two view links, read by their labels, in order. */
  viewLinks(): ResultLink[] {
    const line = this.page.withAttr("data-passages-views")[0];
    return this.page.links(line).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
  }

  /** The page's ordered quotation rows, in displayed order. */
  rows(): PassageRowRead[] {
    return this.page.withAttr("data-passage-row").map((row) => ({
      anchor: row.id ?? "",
      // The stored passage id and each displayed fact are read from their own
      // labelled entry, so a lost label fails here whatever the markup.
      passageId: exactText(this.page.first(row, "data-passage-id")),
      quote: exactText(this.page.first(row, "data-passage-text")),
      offsets: visibleText(this.page.first(row, "data-passage-offsets")),
      citation: visibleText(this.page.first(row, "data-passage-citation")),
      displayedRange: visibleText(this.page.first(row, "data-passage-displayed-range")),
      position: visibleText(this.page.first(row, "data-passage-position")),
      location: visibleText(this.page.first(row, "data-passage-location")),
      continuation: visibleText(this.page.first(row, "data-passage-continuation")),
      bookmark: (this.page.links(row).find((anchor) => visibleText(anchor) === "link to this passage")?.href) ?? "",
      outer: row.outer,
    }));
  }

  /** The passage's own stored id and quote, in displayed order. */
  orderedIds(): string[] {
    return this.rows().map((row) => row.passageId);
  }

  /** The ordered quotes the page displays, exactly as served. */
  orderedQuotes(): string[] {
    return this.rows().map((row) => row.quote);
  }

  /** One row by its stored passage id; a missing or repeated id fails here. */
  row(passageId: string): PassageRowRead {
    const found = this.rows().filter((row) => row.passageId === passageId);
    assert.equal(found.length, 1, `the page displays one row for ${passageId}`);
    return found[0];
  }

  /** One row by its displayed anchor. */
  rowByAnchor(anchor: string): PassageRowRead {
    const found = this.rows().filter((row) => row.anchor === anchor);
    assert.equal(found.length, 1, `the page displays one row for ${anchor}`);
    return found[0];
  }

  /** The first displayed row number from the list's `start`, or 1 when absent. */
  listStart(): number {
    const list = this.page.withAttr("data-passage-list")[0];
    const start = attrOf(list, "start");
    return start === "" ? 1 : Number(start);
  }

  /** The pager, when the page shows one: its links, its page and its row range. */
  pager(): PassagesPager | undefined {
    const nav = this.page.withAttr("data-passages-pager")[0];
    if (nav === undefined) return undefined;
    const link = (rel: string): PagerLink | undefined => {
      const anchor = this.page
        .descendants(nav)
        .find((element) => element.tag === "a" && attrOf(element, "rel") === rel);
      return anchor === undefined
        ? undefined
        : { label: visibleText(anchor), href: anchor.href ?? "" };
    };
    return {
      previous: link("prev"),
      next: link("next"),
      page: visibleText(this.page.first(nav, "data-page-number")),
      range: visibleText(this.page.first(nav, "data-page-range")),
    };
  }

  /**
   * The pager's own visible parts, in document order: its Previous relation,
   * its page count, its row range and its Next relation. A pager that put a
   * count before Previous or ran a relation together with the counts reads
   * differently here, whatever its markup.
   */
  pagerParts(): string[] {
    const nav = this.page.withAttr("data-passages-pager")[0];
    if (nav === undefined) return [];
    return nav.children.map((child) => visibleText(child)).filter((text) => text !== "");
  }

  /** The visible page count the pager states, such as `Page 1 of 2`, or "". */
  pageText(): string {
    return this.pager()?.page ?? "";
  }

  /** The visible row range the pager states, such as `Rows 1–20 of 21`, or "". */
  rowRange(): string {
    return this.pager()?.range ?? "";
  }

  /** The number of rows this page displays. */
  rowCount(): number {
    return this.rows().length;
  }
}

/** One displayed quotation row: its stored id, its exact quote and its fields. */
export interface PassageRowRead {
  /** The row's own `id`, which is also its bookmark target. */
  readonly anchor: string;
  /** The stored passage id the row displays. */
  readonly passageId: string;
  /** The row's displayed quote, exactly as served (whitespace kept). */
  readonly quote: string;
  readonly offsets: string;
  readonly citation: string;
  readonly displayedRange: string;
  readonly position: string;
  /** The source location label, empty when the source records none. */
  readonly location: string;
  /** The continuation label, empty for the passage's first displayed row. */
  readonly continuation: string;
  /** The row's own `link to this passage` destination, fragment included. */
  readonly bookmark: string;
  /** The row's own raw markup, for the escaping checks. */
  readonly outer: string;
}

/** One pager relation. */
export interface PagerLink {
  readonly label: string;
  readonly href: string;
}

/** A passages page's pager: its two relations and its two visible counts. */
export interface PassagesPager {
  readonly previous: PagerLink | undefined;
  readonly next: PagerLink | undefined;
  readonly page: string;
  readonly range: string;
}

/** The width and theme a conflict value is measured at: the served sheet's own default. */
const READ_WIDTH = 1366;
const READ_THEME = "light" as const;

/** Every inline stylesheet a served page carries, joined in source order. */
function servedStyles(html: string): string {
  const blocks: string[] = [];
  for (const match of html.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
    blocks.push(match[1] ?? "");
  }
  assert.ok(blocks.length > 0, "the served page carries its inline stylesheet");
  return blocks.join("");
}

/**
 * The whitespace a browser preserves for one element: its own `white-space`,
 * or the one it inherits from the nearest ancestor that states it. A page that
 * states none anywhere collapses runs, as a browser does.
 */
function whitespaceOf(element: PageElement, style: string): string {
  const css = effectiveCss(style, frameOf(element), { width: READ_WIDTH, theme: READ_THEME });
  if (css.has("white-space")) return css.get("white-space") as string;
  let ancestor = element.ancestors[element.ancestors.length - 1];
  while (ancestor !== undefined) {
    const inherited = effectiveCss(style, frameOf(ancestor), { width: READ_WIDTH, theme: READ_THEME });
    if (inherited.has("white-space")) return inherited.get("white-space") as string;
    ancestor = ancestor.ancestors[ancestor.ancestors.length - 1];
  }
  return "normal";
}

/** The whitespace modes that keep a value's own spaces and line breaks. */
function preservesWhitespace(mode: string): boolean {
  return ["pre", "pre-wrap", "pre-line", "break-spaces"].includes(mode);
}

/** The words one mode shows for a run: collapsed outside, exact when preserved. */
function foldWhitespace(text: string, mode: string): string {
  if (mode === "pre-line") {
    // `pre-line` keeps line breaks and folds spaces.
    return text
      .split(/\n/)
      .map((line) => line.replace(/[ \t\f\r]+/g, " ").trim())
      .filter((line) => line !== "")
      .join("\n");
  }
  if (preservesWhitespace(mode)) return text;
  return text.replace(/\s+/g, " ").trim();
}

/**
 * One labelled conflict value as a reader sees it: the value element's own text
 * read exactly as served, folded by the whitespace mode the served stylesheet
 * gives it (or gives it by inheritance), then the fixed label and its one
 * separator removed. Collapsing whitespace folds runs to one space and trims
 * the outside, exactly as a browser does; a preserving mode keeps the text.
 */
function displayedValue(element: PageElement, label: string, style: string, what: string): string {
  const mode = whitespaceOf(element, style);
  const shown = foldWhitespace(exactText(element), mode);
  const name = label.trim();
  assert.ok(shown.startsWith(name), `the ${what} value carries its own ${name} label`);
  const rest = shown.slice(name.length);
  return rest.startsWith(" ") ? rest.slice(1) : rest;
}

/** Read one rendered import result or passages document. */
export function readTranscript(html: string): TranscriptPage {
  return new TranscriptPage(html);
}
