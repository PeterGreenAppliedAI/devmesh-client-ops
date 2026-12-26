/**
 * Reading one workspace collection the way a person does: the collection's own
 * creation action, its rows in the order it draws them, the labelled columns
 * over each table, the words beside each Due field, the Due groups' captions and
 * the values of the filters above them.
 *
 * The three list families (`/tasks`, `/items`, `/meetings`), the Clients list
 * (`/clients`) and the Due page (`/due`) each mark what a reader needs where it
 * is rendered: the collection's action and empty sentence with a
 * `data-collection-*` hook, every row with `data-row` and its escaped
 * `data-record-id`, every table cell or Due field with the label it belongs to,
 * and the Due groups with their own `data-group`, `data-range` and
 * `data-group-empty`. Nothing here infers a part from a class name or a page
 * position, so a restyle reads the same and a lost part fails the assertion
 * that wanted it.
 *
 * Every lookup is scoped: a row is found inside the collection or Due group
 * that draws it, a table cell's header is read from that table's own
 * `th[scope=col]` at the same position, and a Due value is read beside its own
 * visible label. A missing scope stays empty rather than falling back to a
 * similar-looking link elsewhere on the page.
 */
import assert from "node:assert/strict";
import type { Locator } from "playwright-core";
import { attrOf, glyphIn, Page, readDisclosure, spokenText, visibleText, type PageElement } from "./page-reader.ts";
import { browserStyles, computedPixel, LAYOUT_EPSILON, type BrowserPage, type PageOptions } from "./browser-styles.ts";

/** One anchor as a person reads it: its whole visible name and its destination. */
export interface CollectionLink {
  readonly label: string;
  readonly href: string;
}

/** One table column: the words over it, the sort it offers and its current mark. */
export interface ColumnHeader {
  readonly label: string;
  /** The sort destination the header links, or "" when the column cannot sort. */
  readonly href: string;
  /** The exact `aria-sort` value, or "" when this column is not the effective one. */
  readonly sort: string;
}

/** One visible label rendered inside a cell, and whether assistive technology ignores it. */
export interface CellLabel {
  readonly label: string;
  readonly hidden: boolean;
}

/** One missing-value mark inside a cell: the name assistive technology reads and the visible mark. */
export interface CellMark {
  readonly name: string;
  readonly text: string;
}

/** One row's cell: the header it sits under, its words and its own links. */
export interface RowCell {
  readonly column: string;
  readonly text: string;
  readonly links: readonly CollectionLink[];
  /** The visible labels the cell draws above its value, with their `aria-hidden` state. */
  readonly labels: readonly CellLabel[];
  /** The cells' accessible marks, such as the visible dash and the reason it stands for. */
  readonly marks: readonly CellMark[];
  /** The named decorative glyph this value draws, or "" when it draws none. */
  readonly glyph: string;
  /** The cell's own raw markup, for the escaping and badge checks on the bytes emitted. */
  readonly markup: string;
}

/** One complete label/value pair as a person reads it, and whether it fits. */
export interface CollectionPair {
  /** The column the cell sits under, read from the table's own header. */
  readonly column: string;
  /** The words the cell shows above its value on a phone, else the column's own name. */
  readonly label: string;
  /** The value the cell shows. */
  readonly value: string;
  /** The anchors inside the value. */
  readonly links: readonly CollectionLink[];
  /** True when the label is shown at this width, so the pair reads complete. */
  readonly labelShown: boolean;
  /** True when the whole pair fits the card in the initial horizontal position. */
  readonly fits: boolean;
}

/**
 * One collection table observed at one width and theme: the card's effective
 * content width after its paddings and borders, the table's own minimum, the
 * sort group above the rows, every complete label/value pair and where a work
 * item's kind sits against its title link.
 */
export interface CollectionObservation {
  readonly width: number;
  readonly theme: "light" | "dark";
  /** The room the served card gives the table, in px, after padding and borders. */
  readonly contentWidth: number;
  /** The table's effective `min-width` in px. */
  readonly tableMinWidth: number;
  /** True when the table needs no sideways scroll to show a whole row. */
  readonly horizontalFit: boolean;
  /** The visible `Sort by` label above the table, and whether a person sees it. */
  readonly sortLabel: { readonly text: string; readonly visible: boolean } | undefined;
  /** The header row's own accessible name and the sort each heading offers. */
  readonly sortGroup: {
    readonly label: string;
    readonly links: readonly (CollectionLink & { readonly sort: string })[],
  };
  /** Every cell's complete pair, in cell order. */
  readonly pairs: readonly CollectionPair[];
  /** The work item's kind block against the title link in the same cell. */
  readonly kind:
    | {
        readonly text: string;
        readonly visible: boolean;
        readonly sameCell: boolean;
        readonly beneathTitle: boolean;
      }
    | undefined;
  /** Every sort control above the records: what it says, where it goes, whether a person sees it. */
  readonly sortLinks: readonly SortControl[];
  /** The Tasks group's separate direction picker, or undefined for a family without one. */
  readonly sortDirection: SortDirection | undefined;
  /** Every row's layout at this width: its tracks, cell placement, first-line pair and fields. */
  readonly rows: readonly RowLayout[];
  /** The Meetings presentation the observed record carries: its grouped title, protected identifiers and date room. */
  readonly meeting: MeetingObservation | undefined;
}

/**
 * One meeting record's presentation at one width and theme: the primary and
 * secondary text of its grouped title link, how prominently each is drawn, the
 * protected identifier runs, the last title word's attachment and whether its
 * readable date stays on one line while the title column keeps room to wrap.
 */
export interface MeetingObservation {
  /** The whole linked label, as a person reads it in full. */
  readonly title: string;
  /** The primary text, carrying the title and any generated meeting identifier. */
  readonly primary: string;
  /** The quieter parent context on its own line, or "" for a singleton. */
  readonly secondary: string;
  /** True when the secondary context is a block after the primary text. */
  readonly secondaryOwnLine: boolean;
  /** True when the primary text carries the heavier weight and stronger ink. */
  readonly primaryProminent: boolean;
  /** The final title word and generated identifier when they travel together as one block. */
  readonly tail: string;
  /** Every protected identifier run the record draws, with whether it is kept on one line. */
  readonly identifiers: readonly { readonly text: string; readonly intact: boolean }[];
  /** The readable date as a person reads it. */
  readonly date: string;
  /** True when the date is kept on one line at this width. */
  readonly dateOneLine: boolean;
  /** True when the title column keeps room to wrap beside the date and client columns. */
  readonly titleReflows: boolean;
  /** True when the final title word and identifier can wrap inside their own bounded block. */
  readonly tailBounded: boolean;
  /** The room left to the title column after the content-sized date and client columns, in px. */
  readonly titleRoomPx: number;
  /** True when the date, intact identifiers and title room all fit the available width. */
  readonly fits: boolean;
}

/**
 * One sort control above the records, as a person meets it: the visible words
 * of the anchor, its destination, whether a keyboard can land on it, and the
 * direction words the row shows beside it. The direction words are read apart
 * from the column header's own `aria-sort`, so a page that words the direction
 * beside the anchor and a page that only marks the header can be told apart.
 */
export interface SortControl {
  /** The anchor's visible words, the column name a person reads. */
  readonly label: string;
  /** The anchor's destination, as served. */
  readonly href: string;
  /** True when the control paints and no ancestor hides or clips it. */
  readonly visible: boolean;
  /** True when Tab can land on the control. */
  readonly reachable: boolean;
  /** The direction words shown beside the anchor, or "" when it words none. */
  readonly direction: string;
  /** True when those direction words are shown to a person at this width. */
  readonly directionShown: boolean;
  /** The `aria-sort` the control's own column header states, or "". */
  readonly sort: string;
  /** True when this field is the sorting group's currently selected choice. */
  readonly selected: boolean;
}

/** The Tasks sorting group's separate direction picker, as a person meets it. */
export interface SortDirection {
  /** The word the picker shows for the current direction, such as `Ascending`. */
  readonly word: string;
  /** True when the picker's own word paints at this width. */
  readonly shown: boolean;
  /** True when the native disclosure is open, so its two choices are shown. */
  readonly open: boolean;
  /** The two absolute choices it offers, each with its destination and whether it paints. */
  readonly options: readonly (CollectionLink & { readonly visible: boolean })[];
}

/** One labelled field a person reads after the first line of a card. */
export interface RowField {
  /** The visible label the card shows for this field, or "" when it shows none. */
  readonly label: string;
  /** True when the label paints at this width. */
  readonly labelShown: boolean;
  /** The value the field shows, with the mark words its badges carry. */
  readonly value: string;
  /** The anchors inside the value. */
  readonly links: readonly CollectionLink[];
}

/**
 * One row laid out the way a browser places it at one width: the grid tracks
 * the row resolves, the line each cell lands on, the cell the first line starts
 * with and the one it ends with, and the labelled fields beneath that pair.
 */
export interface RowLayout {
  /** The row's inner content width in px after its own padding, as the tracks share it. */
  readonly contentWidth: number;
  /** The resolved column gap the tracks leave between them, in px. */
  readonly columnGap: number;
  readonly tracks: readonly number[];
  readonly cells: readonly {
    readonly column: string;
    readonly row: number;
    readonly columnSpan: readonly [number, number];
    readonly cssOrder: string;
  }[];
  /** The first line: its leading cell and the cell at its trailing edge. */
  readonly firstLine: {
    readonly leading: string;
    readonly trailing: string;
    readonly leadingLink: CollectionLink | undefined;
    readonly trailingText: string;
    /** The leading cell's used width in px, its share of the row's tracks. */
    readonly leadingWidth: number;
    /** The leading cell's content at its own intrinsic width, before the track shrinks it. */
    readonly leadingIntrinsicWidth: number;
    /** True when the leading track is narrower than its content's intrinsic width. */
    readonly leadingShrinks: boolean;
    /** The number of line fragments the leading cell's value wraps onto. */
    readonly leadingLines: number;
    /** True when every fragment of the leading value stays inside the leading cell's own box. */
    readonly leadingFits: boolean;
    /** The trailing cell's used width in px, the size of its own track. */
    readonly trailingWidth: number;
    /** The trailing cell's content at its own intrinsic width. */
    readonly trailingIntrinsicWidth: number;
  };
  /** The labelled fields in reading order beneath the first line. */
  readonly fields: readonly RowField[];
  /** Every visible label drawn inside the row, so a duplicate is counted. */
  readonly labels: readonly string[];
}

function linksIn(page: Page, scope: PageElement | undefined): readonly CollectionLink[] {
  return page.links(scope).map((anchor) => ({
    label: spokenText(anchor),
    href: anchor.href ?? "",
  }));
}

/** Every labelled element drawn inside a scope, with its `aria-hidden` state. */
function labelsIn(page: Page, scope: PageElement | undefined): readonly CellLabel[] {
  return page.within(scope, "data-field").map((element) => ({
    label: visibleText(element),
    hidden: attrOf(element, "aria-hidden") === "true",
  }));
}

/** Every accessible mark inside a scope: the name a screen reader announces and the visible words. */
function marksIn(page: Page, scope: PageElement | undefined): readonly CellMark[] {
  return page
    .descendants(scope)
    .filter((element) => attrOf(element, "aria-label") !== "")
    .map((element) => ({ name: attrOf(element, "aria-label"), text: visibleText(element) }));
}

/** The one marked element carrying `name` with that exact value, inside a scope. */
function marked(
  page: Page,
  scope: PageElement | undefined,
  name: string,
  value: string,
): PageElement | undefined {
  const found = page.within(scope, name).filter((element) => attrOf(element, name) === value);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * One labelled field's own layout, read the way a browser places it at one
 * width and theme: whether the label and the value sit on one line or stack,
 * and the positive distance the sheet states between them in the direction the
 * field flows. A gap a rule leaves at zero is reported as none.
 */
export interface FieldLayout {
  /** The visible label the field shows, or "" when it shows none. */
  readonly label: string;
  /** True when the label paints at this width. */
  readonly labelShown: boolean;
  /** True when the field lays its label and value out as a flex container. */
  readonly flex: boolean;
  /** The field's resolved flex direction, such as `row` or `column`. */
  readonly direction: string;
  /** True when the label and the value sit side by side on one line. */
  readonly sideBySide: boolean;
  /** True when the value is placed beneath its own label. */
  readonly stacked: boolean;
  /** The resolved gap between the label and the value in px, 0 for none. */
  readonly gap: number;
  /** True when the label cannot shrink below the words it shows. */
  readonly labelHolds: boolean;
  /** True when the value may shrink and wrap inside the field. */
  readonly valueShrinks: boolean;
  /** True when the value wraps rather than overflowing its field. */
  readonly valueWraps: boolean;
  /** The value box's measured minimum width in px: 0 when it may shrink to nothing. */
  readonly valueMinWidth: number;
}

/**
 * One Task or Status pair as a reader meets it: the words of the label and the
 * value, where each sits, the room the value has to wrap in, and whether the
 * label is still told apart from the value by the space between them.
 */
export interface PairLayout {
  readonly label: string;
  readonly value: string;
  readonly layout: FieldLayout;
  /** True when the pair's label and value are told apart at all. */
  readonly separated: boolean;
}

/**
 * One row's Due-scoped layout at one width and theme: the Task and Status pairs
 * that share its first line, which of them leads and trails, how far the whole
 * title may wrap clear of the badge, the facts line's own order and the
 * calendar-to-day gap inside the Due value.
 */
export interface DueRowLayout {
  readonly width: number;
  readonly theme: "light" | "dark";
  /** The Task pair: the label `Task` and the linked title. */
  readonly task: PairLayout;
  /** The Status pair: the label `Status` and its badge. */
  readonly status: PairLayout;
  /** True when Task is the leading field of the shared first line. */
  readonly taskLeads: boolean;
  /** True when Status is the trailing field of the shared first line. */
  readonly statusTrails: boolean;
  /** True when both fields share one parent rather than sitting on their own lines. */
  readonly sameLine: boolean;
  /** True when the row's first line is still laid out as a horizontal flex row. */
  readonly lineHorizontal: boolean;
  /** The complete linked title, as a person reads it in full. */
  readonly title: string;
  /** True when the title may shrink below its container and wrap. */
  readonly titleWraps: boolean;
  /** True when the title takes the remaining room beside the badge rather than overlapping it. */
  readonly titleClearOfBadge: boolean;
  /** The order the facts line's labelled fields stand in. */
  readonly facts: readonly string[];
  /** True when the facts line lays its fields out as a flex container. */
  readonly factsFlex: boolean;
  /** The facts line's resolved flex wrap, such as `wrap` or `nowrap`. */
  readonly factsWrap: string;
  /** True when the Due field takes the trailing edge of the facts line. */
  readonly dateTrails: boolean;
  /** The marked glyph the Due value draws, such as `calendar`. */
  readonly calendar: string;
  /** The semantic day inside the Due value: its visible words and stored day. */
  readonly day: { readonly label: string; readonly day: string } | undefined;
  /** The resolved gap between the calendar glyph and its day in px, 0 for none. */
  readonly calendarGap: number;
  /** True when the calendar and its day are held apart by that gap. */
  readonly calendarSeparated: boolean;
  /** The relative deadline wording the deadline block prints beside its exact date. */
  readonly relative: string;
  /** True when the deadline block's words paint with a positive box inside the row. */
  readonly relativeVisible: boolean;
  /** True when the deadline block's own box lies inside the row's visible bounds. */
  readonly deadlineVisible: boolean;
  /** Where the deadline block sits against the details: `right`, `below` or the row's own width. */
  readonly deadlinePosition: string;
  /** True when the deadline block is the row's trailing column rather than beneath the details. */
  readonly deadlineTrails: boolean;
  /** True when the status badge's box sits clear of every title fragment, vertically as well. */
  readonly badgeClearOfTitle: boolean;
  /** The number of line boxes the title's own link occupies. */
  readonly titleFragments: number;
  /** True when the title keeps its full words inside the row's visible bounds. */
  readonly titleInsideRow: boolean;
}

/** One rendered rectangle, in viewport coordinates, as the browser lays an element out. */
export interface RenderedRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** One labelled field as Chromium renders it at the measured width and theme. */
export interface FieldMeasurement {
  readonly container: RenderedRect;
  readonly label: RenderedRect | null;
  readonly value: RenderedRect | null;
  readonly display: string;
  readonly direction: string;
  readonly minWidth: number;
  readonly containerShrink: number;
  readonly labelShrink: number;
  readonly valueShrink: number;
  readonly overflowWrap: string;
  readonly wordBreak: string;
  readonly valueMinWidth: number;
  readonly labelVisible: boolean;
}

/** Everything one browser measurement reads from a Due row. */
export interface RowMeasurement {
  readonly fields: Readonly<Record<string, FieldMeasurement | null>>;
  readonly row: RenderedRect | null;
  readonly details: RenderedRect | null;
  readonly deadline: RenderedRect | null;
  readonly relative: { readonly text: string; readonly rect: RenderedRect | null; readonly visible: boolean };
  readonly rowtop: {
    readonly display: string;
    readonly direction: string;
    readonly children: readonly string[];
  } | null;
  readonly title: {
    readonly anchor: RenderedRect | null;
    readonly fragments: number;
    readonly boxes: readonly RenderedRect[];
  } | null;
  readonly badge: {
    readonly rect: RenderedRect | null;
    readonly textWrap: string;
    readonly valueShrink: number;
  } | null;
  readonly facts: {
    readonly rect: RenderedRect | null;
    readonly display: string;
    readonly wrap: string;
    readonly fields: readonly string[];
  } | null;
  readonly glyph: { readonly name: string; readonly rect: RenderedRect | null } | null;
  readonly day: { readonly rect: RenderedRect | null; readonly label: string; readonly day: string } | null;
}

/** One field as the page reports it, before its pixel lengths are validated. */
interface RawFieldMeasurement extends Omit<FieldMeasurement, "minWidth" | "valueMinWidth"> {
  readonly minWidth: string;
  readonly valueMinWidth: string;
}

/** Everything one browser measurement reads from a Due row, before validation. */
interface RawRowMeasurement extends Omit<RowMeasurement, "fields"> {
  readonly fields: Readonly<Record<string, RawFieldMeasurement | null>>;
}

/** True when a measured value's computed style lets its words break inside its field. */
function wraps(measured: FieldMeasurement): boolean {
  return measured.overflowWrap === "anywhere" || measured.wordBreak === "break-word";
}

/**
 * One measured field's own layout: whether its label and value share a line or
 * stack, told from the rendered boxes, and the positive distance between them
 * along the axis they actually flow in.
 */
function fieldLayoutOf(label: string, measured: FieldMeasurement | null): FieldLayout {
  if (measured === null) {
    return {
      label,
      labelShown: false,
      flex: false,
      direction: "row",
      sideBySide: false,
      stacked: false,
      gap: 0,
      labelHolds: false,
      valueShrinks: false,
      valueWraps: false,
      valueMinWidth: 0,
    };
  }
  const labelBox = measured.label;
  const valueBox = measured.value;
  const direction = measured.direction === "column" || measured.direction === "column-reverse" ? "column" : "row";
  // Side by side means the value starts to the right of the label's left edge
  // while their boxes still share vertical space; stacking means the value
  // starts below the label's own top edge on the same horizontal line.
  const sideBySide =
    labelBox !== null &&
    valueBox !== null &&
    valueBox.left >= labelBox.right - LAYOUT_EPSILON &&
    Math.min(labelBox.bottom, valueBox.bottom) - Math.max(labelBox.top, valueBox.top) > LAYOUT_EPSILON;
  const stacked =
    labelBox !== null &&
    valueBox !== null &&
    valueBox.top >= labelBox.bottom - LAYOUT_EPSILON &&
    valueBox.left <= labelBox.left + LAYOUT_EPSILON;
  const gap = sideBySide
    ? valueBox.left - labelBox.right
    : stacked
      ? valueBox.top - labelBox.bottom
      : 0;
  return {
    label,
    labelShown: measured.labelVisible && labelBox !== null && labelBox.width > 0 && labelBox.height > 0,
    flex: measured.display === "flex" || measured.display === "inline-flex",
    direction,
    sideBySide,
    stacked,
    gap,
    labelHolds: measured.labelShrink === 0,
    valueShrinks: measured.valueShrink > 0,
    valueWraps: wraps(measured),
    valueMinWidth: measured.valueMinWidth,
  };
}

/** One row of a collection or a Due group, read through its own marked row. */
export class CollectionRow {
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

  /** The row's own raw markup, for the escaping checks that read the bytes emitted. */
  get outer(): string {
    return this.element.outer;
  }

  /** Every anchor inside this row alone, in document order. */
  get links(): readonly CollectionLink[] {
    return linksIn(this.page, this.element);
  }

  /** The one anchor labelled exactly `label` in this row, if it exists. */
  link(label: string): CollectionLink | undefined {
    const found = this.links.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /**
   * The field a person reads beside that label. A Due row states each field
   * inside its own container, whose visible label is read here before the
   * value inside that same container is taken; a table cell marks its own
   * value, so the value carries the label instead. A container whose label
   * words do not match the wanted label yields nothing rather than the
   * nearest value of the same name elsewhere.
   */
  field(label: string): RowCell | undefined {
    // A container whose visible label words read `label` is read first -- a Due
    // row states each field inside its own container, whose shown label is read
    // here before the value inside that same container is taken. Only when the
    // row carries no such container is a cell's own marked value taken, so a
    // table cell, which marks its value instead of showing a row-level label,
    // still reads back. A container whose label words do not match the wanted
    // label yields nothing rather than the nearest value of the same name.
    const containers = this.page
      .within(this.element, "data-field-label")
      .filter((element) => this.page.within(element, "data-field-value").length > 0);
    const container = this.fieldContainer(containers, label);
    const value = containers.length === 0
      ? marked(this.page, this.element, "data-field-value", label)
      : container === undefined
        ? undefined
        : this.page.first(container, "data-field-value");
    if (value === undefined) return undefined;
    return {
      column: label,
      text: spokenText(value),
      links: linksIn(this.page, value),
      labels: labelsIn(this.page, value),
      marks: marksIn(this.page, value),
      glyph: glyphIn(value),
      markup: value.outer,
    };
  }

  /**
   * The row's container for that visible label, so a test can place the field
   * among the facts line's own children and read the layout it earns.
   */
  fieldElement(label: string): PageElement | undefined {
    const containers = this.page
      .within(this.element, "data-field-label")
      .filter((element) => this.page.within(element, "data-field-value").length > 0);
    return this.fieldContainer(containers, label);
  }

  /**
   * The one field container whose visible label words -- everything it shows
   * before the value it holds -- read exactly as the wanted label.
   */
  private fieldContainer(
    containers: readonly PageElement[],
    label: string,
  ): PageElement | undefined {
    const matching = containers.filter((container) => {
      const value = this.page.first(container, "data-field-value");
      const shown = visibleText(container);
      const words = visibleText(value);
      const before = shown.endsWith(words) ? shown.slice(0, shown.length - words.length) : shown;
      return before.trim() === label;
    });
    return matching.length === 1 ? matching[0] : undefined;
  }

  /** The linked record title: the row's title field's anchor, or its first anchor. */
  get title(): string {
    return this.field("Title")?.links[0]?.label ?? this.links[0]?.label ?? "";
  }

  /**
   * The row's own title anchor, the element a reader sees as the record's name:
   * the anchor inside the Title field (a Due row's `Task` value or a table's
   * marked Title cell), else the row's first anchor. The action a row offers
   * beside it is never taken here.
   */
  get titleElement(): PageElement | undefined {
    const field = this.field("Task") ?? this.field("Title");
    const scope = field === undefined ? undefined : this.valueElement(field.column);
    const anchors = scope === undefined ? [] : this.page.links(scope);
    return anchors[0] ?? this.page.links(this.element)[0];
  }

  /**
   * The marked value element a named field holds, so a test compares the title
   * the reader sees with the label beside it and with its own ancestors.
   */
  valueElement(label: string): PageElement | undefined {
    const container = this.fieldElement(label);
    if (container !== undefined) return this.page.first(container, "data-field-value");
    return marked(this.page, this.element, "data-field-value", label);
  }

  /** The record's own detail destination. */
  get href(): string {
    return this.field("Title")?.links[0]?.href ?? this.links[0]?.href ?? "";
  }

  /**
   * The work item's kind: the marked block the Title cell draws beneath its
   * link, as words, or "" for a record that has no kind.
   */
  get kind(): string {
    return visibleText(this.kindElement);
  }

  /** The kind's own element, so a test can place it against the title link. */
  get kindElement(): PageElement | undefined {
    return this.page.within(this.element, "data-item-kind")[0];
  }

  /**
   * The row observed at one width and theme in Chromium: the Task and Status
   * pairs on its first line, where each sits, whether the whole title wraps
   * clear of the badge, the facts line's own order and trailing field, and the
   * calendar-to-day gap inside the Due value. Every judgement is made from the
   * served document's computed styles and rendered rectangles, so a page
   * assertion states the reader-visible outcome the browser lays out rather
   * than a rule's text.
   */
  async dueLayout(view: BrowserPage, options: PageOptions): Promise<DueRowLayout> {
    const measured = await this.measure(view);
    const task = this.pairFrom("Task", measured.fields["Task"] ?? null);
    const status = this.pairFrom("Status", measured.fields["Status"] ?? null);
    const taskMeasure = measured.fields["Task"] ?? null;
    const taskRect = taskMeasure?.container ?? null;
    const statusRect = measured.fields["Status"]?.container ?? null;
    const rowtop = measured.rowtop;
    const sameLine =
      rowtop !== null &&
      rowtop.children.length === 2 &&
      rowtop.children[0] === "Task" &&
      rowtop.children[1] === "Status";
    const lineHorizontal = rowtop !== null && rowtop.display === "flex" && rowtop.direction !== "column";
    const verticalOverlap =
      taskRect !== null && statusRect !== null
        ? Math.min(taskRect.bottom, statusRect.bottom) - Math.max(taskRect.top, statusRect.top)
        : 0;
    const taskLeads =
      sameLine &&
      verticalOverlap > LAYOUT_EPSILON &&
      taskRect !== null &&
      statusRect !== null &&
      taskRect.left < statusRect.left;
    const statusTrails =
      sameLine &&
      verticalOverlap > LAYOUT_EPSILON &&
      taskRect !== null &&
      statusRect !== null &&
      statusRect.left >= taskRect.right - LAYOUT_EPSILON &&
      statusRect.right >= taskRect.right - LAYOUT_EPSILON;
    const title = measured.title;
    const badge = measured.badge;
    const titleWraps =
      taskMeasure !== null &&
      taskMeasure.containerShrink > 0 &&
      taskMeasure.minWidth <= LAYOUT_EPSILON &&
      wraps(taskMeasure);
    // A badge keeps its words on one line and its value does not shrink, so the
    // measured title box never reaches across the badge's leading edge.
    const badgeHolds = badge !== null && badge.textWrap.includes("nowrap") && badge.valueShrink === 0;
    // The title stays clear of the badge when every line box it wraps onto ends
    // before the badge's own column or sits wholly above or below it.
    const titleClearOfBadge =
      title !== null &&
      title.anchor !== null &&
      badgeHolds &&
      badge !== null &&
      badge.rect !== null &&
      (title.boxes ?? []).length > 0 &&
      (title.boxes ?? []).every(
        (box) =>
          box.right <= badge.rect!.left + LAYOUT_EPSILON ||
          box.bottom <= badge.rect!.top + LAYOUT_EPSILON ||
          box.top >= badge.rect!.bottom - LAYOUT_EPSILON,
      );
    // The facts line is the row's own direct child that carries the Due field:
    // its direct labelled children are the facts a person reads, in order, and
    // the Due field's trailing edge reaches the line's available right edge.
    const facts = measured.facts;
    const factFields = facts?.fields ?? [];
    const dueRect = measured.fields["Due"]?.container ?? null;
    // The Due field is the deadline block's own content, so the day trails the
    // row when the deadline block stands at the row's trailing side.
    const dateTrails =
      dueRect !== null &&
      measured.deadline !== null &&
      measured.details !== null &&
      measured.deadline.left >= measured.details.right - LAYOUT_EPSILON &&
      dueRect.right <= (measured.row?.right ?? dueRect.right) + LAYOUT_EPSILON;
    const glyph = measured.glyph;
    const day = measured.day;
    const calendarGap =
      glyph !== null && glyph.rect !== null && day !== null && day.rect !== null
        ? day.rect.left - glyph.rect.right
        : 0;
    const calendar = glyph?.name ?? "";
    // The deadline block is the Due field's own container, so its placement and
    // visibility are read from the same measured boxes the row lays out.
    const deadlineRect = measured.deadline;
    const detailsRect = measured.details;
    const rowRect = measured.row;
    const deadlineVisible =
      deadlineRect !== null &&
      rowRect !== null &&
      deadlineRect.width > 0 &&
      deadlineRect.height > 0 &&
      deadlineRect.top >= rowRect.top - LAYOUT_EPSILON &&
      deadlineRect.bottom <= rowRect.bottom + LAYOUT_EPSILON &&
      deadlineRect.right <= rowRect.right + LAYOUT_EPSILON;
    const deadlineSideBySide =
      deadlineRect !== null &&
      detailsRect !== null &&
      deadlineRect.left >= detailsRect.right - LAYOUT_EPSILON &&
      Math.min(deadlineRect.bottom, detailsRect.bottom) - Math.max(deadlineRect.top, detailsRect.top) >
        LAYOUT_EPSILON;
    const deadlineBeneath =
      deadlineRect !== null && detailsRect !== null && deadlineRect.top >= detailsRect.bottom - LAYOUT_EPSILON;
    const deadlinePosition = deadlineSideBySide ? "right" : deadlineBeneath ? "below" : "overlapping";
    const titleBoxes = title?.boxes ?? [];
    const badgeRect = badge?.rect ?? null;
    const badgeClearOfTitle =
      badgeRect !== null &&
      titleBoxes.length > 0 &&
      titleBoxes.every(
        (box) =>
          box.right <= badgeRect.left + LAYOUT_EPSILON ||
          box.bottom <= badgeRect.top + LAYOUT_EPSILON ||
          box.top >= badgeRect.bottom - LAYOUT_EPSILON,
      );
    const titleInsideRow =
      rowRect !== null &&
      titleBoxes.length > 0 &&
      titleBoxes.every(
        (box) => box.left >= rowRect.left - LAYOUT_EPSILON && box.right <= rowRect.right + LAYOUT_EPSILON,
      );
    return {
      width: options.width,
      theme: options.theme,
      task,
      status,
      taskLeads,
      statusTrails,
      sameLine,
      lineHorizontal,
      title: task.value,
      titleWraps,
      titleClearOfBadge,
      facts: factFields,
      factsFlex: facts !== null && (facts.display === "flex" || facts.display === "inline-flex"),
      factsWrap: facts?.wrap ?? "",
      dateTrails,
      calendar,
      day: day === null ? undefined : { label: day.label, day: day.day },
      calendarGap,
      calendarSeparated: calendarGap > 0 && calendar !== "" && day !== null,
      relative: measured.relative.text,
      relativeVisible: measured.relative.visible && measured.relative.rect !== null && measured.relative.rect.width > 0,
      deadlineVisible,
      deadlinePosition,
      deadlineTrails: deadlineSideBySide,
      badgeClearOfTitle,
      titleFragments: title?.fragments ?? 0,
      titleInsideRow,
    };
  }

  /** One labelled field's own layout at one width and theme, as Chromium places it. */
  async fieldLayout(view: BrowserPage, label: string, options: PageOptions): Promise<FieldLayout> {
    void options;
    const measured = await this.measure(view);
    return fieldLayoutOf(label, measured.fields[label] ?? null);
  }

  /** One labelled pair: its words, its rendered layout and whether its parts are told apart. */
  async pairLayout(view: BrowserPage, label: string, options: PageOptions): Promise<PairLayout> {
    void options;
    const measured = await this.measure(view);
    return this.pairFrom(label, measured.fields[label] ?? null);
  }

  /** One pair assembled from an already measured field, without reading the page again. */
  private pairFrom(label: string, measured: FieldMeasurement | null): PairLayout {
    const layout = fieldLayoutOf(label, measured);
    return {
      label,
      value: this.field(label)?.text ?? "",
      layout,
      separated: layout.labelShown && (layout.gap > 0 || layout.stacked),
    };
  }

  /** The live element this row draws, found by its stored id where it is rendered. */
  private liveRow(view: BrowserPage): Locator {
    return view.locator(`[data-record-id=${JSON.stringify(this.id)}]`).first();
  }

  /** Measure this row's fields, title, badge, facts line and Due value in Chromium. */
  private async measure(view: BrowserPage): Promise<RowMeasurement> {
    const labels = ["Task", "Status", "Owner", "Priority", "Due"];
    const raw = await this.liveRow(view).evaluate((row, wanted): RawRowMeasurement => {
      const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      const rectOf = (element: Element | null): RenderedRect | null => {
        if (element === null) return null;
        const box = element.getBoundingClientRect();
        return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
      };
      // A fully clipped element -- hidden by its own clip or clip-path, or by any
      // ancestor that clips its subtree away -- paints nothing a reader can see.
      const clipped = (style: CSSStyleDeclaration): boolean => {
        const clipPath = style.clipPath.replace(/\s+/g, "");
        if (clipPath === "inset(50%)" || clipPath === "inset(50%50%50%50%)") return true;
        const clip = style.clip.replace(/\s+/g, " ").trim();
        return /^rect\(0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?\)$/.test(clip);
      };
      const visible = (element: Element | null): boolean => {
        if (element === null) return false;
        for (let node: Element | null = element; node !== null; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (clipped(style)) return false;
        }
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      };
      const number = (value: string): number => {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const containerOf = (label: string): Element | null =>
        Array.from(row.querySelectorAll("[data-field-label]")).find(
          (element) =>
            element.getAttribute("data-field-label") === label &&
            element.querySelector("[data-field-value]") !== null,
        ) ?? null;
      const fieldOf = (label: string): RawFieldMeasurement | null => {
        const container = containerOf(label);
        if (container === null) return null;
        const valueElement = container.querySelector("[data-field-value]");
        const labelElement =
          Array.from(container.children).find((child) => child.classList.contains("field-label")) ??
          container.querySelector(".field-label");
        const containerStyle = getComputedStyle(container);
        const labelStyle = labelElement === null ? null : getComputedStyle(labelElement);
        const valueStyle = valueElement === null ? null : getComputedStyle(valueElement);
        return {
          container: rectOf(container) ?? zero,
          label: rectOf(labelElement),
          value: rectOf(valueElement),
          display: containerStyle.display,
          direction: containerStyle.flexDirection,
          minWidth: containerStyle.minWidth,
          containerShrink: number(containerStyle.flexShrink),
          labelShrink: labelStyle === null ? 1 : number(labelStyle.flexShrink),
          valueShrink: valueStyle === null ? 1 : number(valueStyle.flexShrink),
          overflowWrap: valueStyle === null ? "" : valueStyle.overflowWrap,
          wordBreak: valueStyle === null ? "" : valueStyle.wordBreak,
          valueMinWidth: valueStyle === null ? "0px" : valueStyle.minWidth,
          labelVisible: visible(labelElement),
        };
      };
      const fields: Record<string, RawFieldMeasurement | null> = {};
      for (const label of wanted) fields[label] = fieldOf(label);
      const taskContainer = containerOf("Task");
      const rowtopElement = taskContainer === null ? null : taskContainer.parentElement;
      const rowtopStyle = rowtopElement === null ? null : getComputedStyle(rowtopElement);
      const rowtop =
        rowtopElement === null || rowtopStyle === null
          ? null
          : {
              display: rowtopStyle.display,
              direction: rowtopStyle.flexDirection,
              children: Array.from(rowtopElement.children)
                .filter((child) => child.hasAttribute("data-field-label"))
                .map((child) => child.getAttribute("data-field-label") ?? ""),
            };
      const taskValue = taskContainer === null ? null : taskContainer.querySelector("[data-field-value]");
      const titleAnchor = taskValue === null ? null : taskValue.querySelector("a");
      const titleBoxes =
        titleAnchor === null
          ? []
          : Array.from(titleAnchor.getClientRects()).map((box) => ({
              left: box.left,
              top: box.top,
              right: box.right,
              bottom: box.bottom,
              width: box.width,
              height: box.height,
            }));
      const title =
        titleAnchor === null
          ? null
          : { anchor: rectOf(titleAnchor), fragments: titleAnchor.getClientRects().length, boxes: titleBoxes };
      const statusContainer = containerOf("Status");
      const statusValue = statusContainer === null ? null : statusContainer.querySelector("[data-field-value]");
      const badgeElement = statusValue === null ? null : statusValue.querySelector("[data-tone]");
      const badge =
        badgeElement === null
          ? null
          : {
              rect: rectOf(badgeElement),
              textWrap: getComputedStyle(badgeElement).textWrap,
              valueShrink: statusValue === null ? 1 : number(getComputedStyle(statusValue).flexShrink),
            };
      const dueContainer = containerOf("Due");
      const deadlineElement =
        dueContainer === null ? null : dueContainer.parentElement;
      const detailsElement =
        deadlineElement === null || deadlineElement.parentElement === null
          ? null
          : Array.from(deadlineElement.parentElement.children).find(
              (child) => child !== deadlineElement && child.classList.contains("details"),
            ) ?? null;
      const relativeElement =
        deadlineElement === null ? null : deadlineElement.querySelector("[data-deadline]");
      const relative =
        relativeElement === null
          ? { text: "", rect: null, visible: false }
          : {
              text: (relativeElement.textContent ?? "").replace(/\s+/g, " ").trim(),
              rect: rectOf(relativeElement),
              visible: visible(relativeElement),
            };
      const factsElement = (() => {
        const ownerContainer = containerOf("Owner");
        const priorityContainer = containerOf("Priority");
        const holder = ownerContainer ?? priorityContainer;
        if (holder === null || holder.parentElement === null) return null;
        return holder.parentElement === row ? holder : holder.parentElement;
      })();
      const factsStyle = factsElement === null ? null : getComputedStyle(factsElement);
      const facts =
        factsElement === null || factsStyle === null
          ? null
          : {
              rect: rectOf(factsElement),
              display: factsStyle.display,
              wrap: factsStyle.flexWrap,
              fields: Array.from(factsElement.children)
                .filter(
                  (child) =>
                    (child.getAttribute("data-field-label") ?? "") !== "" &&
                    child.querySelector("[data-field-value]") !== null,
                )
                .map((child) => child.getAttribute("data-field-label") ?? ""),
            };
      const dueValue = dueContainer === null ? null : dueContainer.querySelector("[data-field-value]");
      // The calendar is the SVG drawn inside the Due value's marked wrapper: the
      // wrapper alone paints nothing, so only a positively sized SVG reports it.
      const glyphWrapper = dueValue === null ? null : dueValue.querySelector("[data-icon]");
      const glyphSvg = glyphWrapper === null ? null : glyphWrapper.querySelector("svg");
      const glyphBox = rectOf(glyphSvg);
      const glyph =
        glyphWrapper === null || glyphBox === null || glyphBox.width <= 0 || glyphBox.height <= 0
          ? null
          : { name: glyphWrapper.getAttribute("data-icon") ?? "", rect: glyphBox };
      const dayElement = dueValue === null ? null : dueValue.querySelector("time");
      const day =
        dayElement === null
          ? null
          : {
              rect: rectOf(dayElement),
              label: (dayElement.textContent ?? "").replace(/\s+/g, " ").trim(),
              day: dayElement.getAttribute("datetime") ?? "",
            };
      return {
        fields,
        row: rectOf(row),
        details: rectOf(detailsElement),
        deadline: rectOf(deadlineElement),
        relative,
        rowtop,
        title,
        badge,
        facts,
        glyph,
        day,
      };
    }, labels);
    const validated: Record<string, FieldMeasurement | null> = {};
    for (const [label, field] of Object.entries(raw.fields)) {
      validated[label] = field === null || field === undefined
        ? null
        : {
            ...field,
            minWidth: computedPixel(field.minWidth, `row ${this.id} ${label} min-width`),
            valueMinWidth: computedPixel(field.valueMinWidth, `row ${this.id} ${label} value min-width`),
          };
    }
    return { ...raw, fields: validated };
  }

  /** The date this row displays, read from the row's own `time` element. */
  get date(): string {
    return this.time?.label ?? "";
  }

  /** The stored day this row's `time` element carries, or "". */
  get datetime(): string {
    return attrOf(this.time?.element, "datetime");
  }

  /** The row's first `time` element, as its displayed words and stored day. */
  get time(): { readonly element: PageElement; readonly label: string; readonly day: string } | undefined {
    const element = this.page.descendants(this.element).find((child) => child.tag === "time");
    return element === undefined
      ? undefined
      : { element, label: visibleText(element), day: attrOf(element, "datetime") };
  }
}

/** One Due group: its heading, its range caption, its Add action, its rows or its empty sentence. */
export class DueGroup {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The group's own key: the heading words it is marked with. */
  get key(): string {
    return attrOf(this.element, "data-group");
  }

  /** The heading a person reads over the group, apart from its count chip. */
  get title(): string {
    const heading = this.page.descendants(this.element).find((element) => element.tag === "h2");
    return visibleText(this.page.within(heading, "data-group-title")[0]);
  }

  /** The numeric count the band prints in its chip beside the heading, or "" when it prints none. */
  get printedCount(): string {
    const chip = this.page.within(this.element, "data-group-count")[0];
    return visibleText(chip);
  }

  /** The count the band's heading states as words, such as `2 tasks`. */
  get countWords(): string {
    return visibleText(this.page.within(this.element, "data-group-count-said")[0]);
  }

  /** The range caption beside the heading. */
  get range(): string {
    return visibleText(marked(this.page, this.element, "data-range", this.key));
  }

  /** The stored days the range caption states, in the order the caption reads them. */
  get days(): readonly string[] {
    return this.page
      .descendants(marked(this.page, this.element, "data-range", this.key))
      .filter((element) => element.tag === "time")
      .map((element) => attrOf(element, "datetime"));
  }

  /** The group's own missing-task sentence, or "" when it shows rows. */
  get guidance(): string {
    return visibleText(marked(this.page, this.element, "data-group-empty", this.key));
  }

  /** True when the group states its own empty sentence rather than rows. */
  get empty(): boolean {
    return this.guidance !== "";
  }

  /** Every anchor inside this group alone, in document order. */
  get links(): readonly CollectionLink[] {
    return linksIn(this.page, this.element);
  }

  /** Every task row this group draws, in document order. */
  get rows(): readonly CollectionRow[] {
    return this.page
      .within(this.element, "data-record-id")
      .map((element) => new CollectionRow(this.page, element));
  }

  /**
   * The heading element the group draws its name in, so a test reads the
   * group's own Add action beside it rather than another band's.
   */
  get heading(): PageElement | undefined {
    return this.page
      .descendants(this.element)
      .find((element) => element.tag === "h2");
  }

  /**
   * The group's own creation control, read beside its name: the anchor the band
   * draws in its heading, never a title link inside a row it lists. The Due
   * page now keeps its one action beside the page heading, so a band that
   * offers no action of its own answers none.
   */
  get actionElement(): PageElement | undefined {
    const rows = this.page.within(this.element, "data-record-id");
    const inRow = (anchor: PageElement): boolean => rows.some((row) => anchor.ancestors.includes(row));
    return this.page.links(this.element).filter((anchor) => !inRow(anchor))[0];
  }

  /** The one row carrying that stored id inside this group, if it exists. */
  row(id: string): CollectionRow | undefined {
    const found = this.rows.filter((entry) => entry.id === id);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The group's own Add task action, which only a band that draws one offers. */
  get add(): CollectionLink | undefined {
    const found = this.links.filter((link) => link.label === "Add task");
    return found.length === 1 ? found[0] : undefined;
  }
}

/**
 * One calendar tile as a reader meets it: its own date, the words it shows in
 * the tile (`Today` or the abbreviated weekday), its unpadded number, the
 * accessible words naming the month, year and task count, the count itself, its
 * decorative marker and whether it is highlighted as today.
 */
export interface CalendarTile {
  readonly date: string;
  readonly words: string;
  readonly number: string;
  readonly said: string;
  readonly tasks: number;
  readonly marker: boolean;
  readonly today: boolean;
  readonly month: string;
}

/** The Due page's rolling calendar panel: its heading, range, eight tiles and footer tallies. */
export interface DueCalendar {
  readonly heading: string;
  readonly range: string;
  readonly rangeDays: readonly string[];
  readonly days: readonly CalendarTile[];
  readonly total: string;
  readonly dueToday: string;
}

/** One native select the page offers, by the label associated with it. */
export interface FilterSelect {
  /** The label a person reads beside the control, such as `Owner`. */
  readonly label: string;
  /** The control's submitted name, such as `owner`. */
  readonly name: string;
  /** Every option, by value, with the words it shows. */
  readonly options: readonly { readonly value: string; readonly label: string }[];
  /** The value the select submits now: the chosen option, or the first one. */
  readonly selected: string;
}

/** The Due page as a person reads it: the day, the filter, the groups and the rows. */
export class DuePage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** The introduction element above the filter. */
  private get introductionElement(): PageElement | undefined {
    return this.page.withAttr("data-due-introduction")[0];
  }

  /** The introduction's own words, with the day it states. */
  get introduction(): string {
    return visibleText(this.introductionElement);
  }

  /** The local day the introduction states, from its own `time`. */
  get day(): string {
    const time = this.page.descendants(this.introductionElement).find((element) => element.tag === "time");
    return attrOf(time, "datetime");
  }

  /** The filter form element, or undefined when the page offers none. */
  private get form(): PageElement | undefined {
    return this.page.withAttr("data-due-filter")[0];
  }

  /** The filter form's own action, or "" when the page offers none. */
  get formAction(): string {
    return attrOf(this.form, "action");
  }

  /** The filter form's own method, lowercased. */
  get formMethod(): string {
    return attrOf(this.form, "method").toLowerCase();
  }

  /** The native selects the filter offers, each by its own associated label. */
  get filters(): readonly FilterSelect[] {
    const form = this.form;
    if (form === undefined) return [];
    const labels = this.page.descendants(form).filter((element) => element.tag === "label");
    return this.page
      .descendants(form)
      .filter((element) => element.tag === "select")
      .map((select) => {
        const wanted = attrOf(select, "id");
        const named = wanted === "" ? undefined : labels.find((element) => attrOf(element, "for") === wanted);
        const wrapping = labels.find((element) => this.page.descendants(element).includes(select));
        const options = this.page
          .descendants(select)
          .filter((element) => element.tag === "option")
          .map((option) => ({ value: attrOf(option, "value"), label: visibleText(option) }));
        const chosen = this.page
          .descendants(select)
          .filter((element) => element.tag === "option")
          .find((option) => option.attrs.some((entry) => entry.name === "selected"));
        // A browser submits the first option when none is marked chosen.
        const selected = chosen === undefined ? options[0]?.value ?? "" : attrOf(chosen, "value");
        return { label: visibleText(named ?? wrapping), name: attrOf(select, "name"), options, selected };
      });
  }

  /** The one select a person finds under that label, if the form offers it. */
  filter(label: string): FilterSelect | undefined {
    const found = this.filters.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The page's rolling calendar panel, read from its own marked elements. */
  get calendar(): DueCalendar {
    const root = this.page.withAttr("data-due-calendar")[0];
    const rangeElement = this.page.descendants(root).find((element) => attrOf(element, "data-calendar-range") !== undefined);
    const tiles = this.page.within(root, "data-calendar-day").map((tile) => {
      const time = this.page.descendants(tile).find((element) => element.tag === "time");
      const wordsElement = this.page.descendants(time).find((element) => element.tag === "span");
      const numberElement = this.page.descendants(time).find((element) => element.tag === "b");
      const monthElement = this.page.descendants(tile).find((element) => attrOf(element, "class").includes("calendar-month"));
      const said = visibleText(this.page.within(tile, "data-calendar-said")[0]);
      const parsed = Number(attrOf(tile, "data-calendar-tasks"));
      return {
        date: attrOf(time, "datetime"),
        words: visibleText(wordsElement),
        number: visibleText(numberElement),
        said,
        tasks: Number.isFinite(parsed) ? parsed : 0,
        marker: this.page.within(tile, "data-calendar-marker").length > 0,
        today: attrOf(tile, "aria-current") === "date",
        month: visibleText(monthElement),
      };
    });
    return {
      heading: visibleText(root === undefined ? undefined : this.page.descendants(root).find((element) => attrOf(element, "data-calendar-title") !== undefined)),
      range: visibleText(rangeElement),
      rangeDays: this.page
        .descendants(rangeElement)
        .filter((element) => element.tag === "time")
        .map((element) => attrOf(element, "datetime")),
      days: tiles,
      total: visibleText(this.page.within(root, "data-calendar-total")[0]),
      dueToday: visibleText(this.page.within(root, "data-calendar-due-today")[0]),
    };
  }

  /** Every task-creation anchor in main, in document order, duplicates included. */
  get taskActions(): readonly CollectionLink[] {
    const main = this.page.elements.find((element) => element.tag === "main");
    return linksIn(this.page, main).filter((link) => link.href === "/new/task" || link.href.startsWith("/new/task?"));
  }

  /** Every group the page draws, in document order. */
  get groups(): readonly DueGroup[] {
    return this.page.withAttr("data-group").map((element) => new DueGroup(this.page, element));
  }

  /** The one group a person finds under that heading, if it exists. */
  group(title: string): DueGroup | undefined {
    const found = this.groups.filter((entry) => entry.title === title);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The task ids one group draws, in page order; no group shows no ids. */
  idsOf(title: string): readonly string[] {
    return (this.group(title)?.rows ?? []).map((row) => row.id);
  }

  /** The one row carrying that stored id inside the main landmark, if unique. */
  row(id: string): CollectionRow | undefined {
    const main = this.page.elements.find((element) => element.tag === "main");
    const found = this.page
      .within(main, "data-record-id")
      .filter((element) => attrOf(element, "data-record-id") === id);
    return found.length === 1 ? new CollectionRow(this.page, found[0]) : undefined;
  }

  /** The group a stored task id is drawn in, or "" when the page shows it nowhere. */
  groupOf(id: string): string {
    return this.groups.find((group) => group.rows.some((row) => row.id === id))?.key ?? "";
  }
}

/**
 * One rendered collection list: the family's own action, its empty sentence or
 * its one table, read inside the labelled, focusable scroll region.
 */
export class CollectionPage {
  readonly page: Page;

  /** The family this document is, such as `tasks`, `items`, `meetings` or `clients`. */
  readonly collection: string;

  constructor(html: string, collection: string) {
    this.page = new Page(html);
    this.collection = collection;
  }

  /**
   * The collection's own scope: its scroll region, read inside the list panel
   * that draws it when the page composes two panels, so a composed Tasks
   * document's board cards are never counted as this collection's rows.
   */
  get scope(): PageElement | undefined {
    const pool = this.panel === undefined ? this.page.elements : this.page.within(this.panel, "data-collection");
    return pool.find((element) => attrOf(element, "data-collection") === this.collection);
  }

  /**
   * The region that draws this collection: the list panel of a composed Tasks
   * document when the page has one, else the whole main landmark of a
   * standalone collection page.
   */
  private get panel(): PageElement | undefined {
    const panel = this.page.having("data-panel", "task-list")[0];
    // A composed Tasks document draws the table in its own list panel; a
    // standalone collection page draws it in the one main landmark. A fragment
    // a test slices out of a document has neither, so the whole element list is
    // the scope and the region itself is found there.
    return panel ?? this.main ?? this.page.elements[0];
  }

  /** The main landmark, which holds the action, the empty sentence and the rows. */
  private get main(): PageElement | undefined {
    return this.page.elements.find((element) => element.tag === "main");
  }

  /** The collection's own creation action, from its scope above the rows. */
  get add(): CollectionLink | undefined {
    const action = marked(this.page, this.main, "data-collection-action", this.collection);
    const found = linksIn(this.page, action);
    return found.length === 1 ? found[0] : undefined;
  }

  /**
   * The collection's own creation control, scoped to its own action wrapper.
   * The wrapper a populated client directory renders also holds its record
   * links, so a record row's own title anchor is never taken for the control:
   * only an anchor outside every row counts, and a wrapper that still offers
   * zero or several yields none rather than a guess.
   */
  get actionElement(): PageElement | undefined {
    const wrapper = marked(this.page, this.main, "data-collection-action", this.collection);
    const rows = this.page.within(wrapper, "data-record-id");
    const inRow = (anchor: PageElement): boolean => rows.some((row) => anchor.ancestors.includes(row));
    const anchors = this.page.links(wrapper).filter((anchor) => !inRow(anchor));
    return anchors.length === 1 ? anchors[0] : undefined;
  }

  /** The collection's missing-record sentence, or "" when it shows rows. */
  get guidance(): string {
    return visibleText(marked(this.page, this.main, "data-collection-empty", this.collection));
  }

  /** True when the collection states its own empty sentence and draws no table. */
  get empty(): boolean {
    return this.guidance !== "";
  }

  /** The table element inside this collection's scope, if it draws one. */
  get table(): PageElement | undefined {
    return this.scope === undefined
      ? undefined
      : this.page.descendants(this.scope).find((element) => element.tag === "table");
  }

  /** Every row this collection draws, in document order. */
  get rows(): readonly CollectionRow[] {
    return this.page
      .within(this.scope, "data-record-id")
      .map((element) => new CollectionRow(this.page, element));
  }

  /** The stored ids this collection draws, in document order. */
  get ids(): readonly string[] {
    return this.rows.map((row) => row.id);
  }

  /**
   * The remembered-history disclosures this collection draws under its leading
   * table, in the order they stand. Each period keeps its own summary, open
   * state and revealed rows, read through the shared disclosure reader.
   */
  get historyPeriods(): readonly {
    readonly period: string;
    readonly kind: string;
    readonly count: string;
    readonly summary: string;
    readonly open: boolean;
    readonly rows: readonly CollectionRow[];
  }[] {
    const pool = this.panel === undefined ? this.page.elements : this.page.within(this.panel, "data-history-period");
    return pool.map((element) => {
      const reading = readDisclosure(this.page, element);
      return {
        period: attrOf(element, "data-history-period"),
        kind: attrOf(element, "data-history-kind"),
        count: attrOf(element, "data-history-count"),
        summary: reading?.summary ?? "",
        open: reading?.open ?? false,
        rows: (reading?.rows ?? []).map((one) => new CollectionRow(this.page, one)),
      };
    });
  }

  /** The stored ids the revealed history draws, in document order. */
  get historyIds(): readonly string[] {
    return this.historyPeriods.flatMap((one) => one.rows.map((row) => row.id));
  }

  /** The one revealed history row carrying that stored id, if it is unique. */
  historyRow(id: string): CollectionRow | undefined {
    const found = this.historyPeriods.flatMap((one) => one.rows).filter((row) => row.id === id);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one row carrying that stored id inside this collection, if it exists. */
  row(id: string): CollectionRow | undefined {
    const found = this.rows.filter((row) => row.id === id);
    return found.length === 1 ? found[0] : undefined;
  }

  /**
   * The Tasks List's own labelled sorting group, read independently of the
   * plain headings through its semantic controls: the three field choices with
   * their destinations and which is current, and the native direction picker's
   * word and its two absolute choices.
   */
  observeGroup(): {
    readonly label: string;
    readonly fields: readonly { readonly label: string; readonly href: string; readonly current: boolean }[];
    readonly direction: {
      readonly word: string;
      readonly open: boolean;
      readonly options: readonly { readonly label: string; readonly href: string }[];
    };
  } {
    const group = this.page.withAttr("data-sort-group")[0];
    assert.ok(group !== undefined, "the Tasks list draws one labelled sorting group");
    const labelEl = this.page.descendants(group).find((one) => attrOf(one, "id") === attrOf(group, "aria-labelledby"));
    const picker = this.page.within(group, "data-direction-picker")[0];
    assert.ok(picker !== undefined, "the group draws one direction picker");
    const wordEl = this.page.within(picker, "data-direction-value")[0];
    return {
      label: visibleText(labelEl),
      fields: this.page.within(group, "data-sort-field").map((anchor) => ({
        label: visibleText(anchor),
        href: anchor.href ?? "",
        current: attrOf(anchor, "aria-current") === "true",
      })),
      direction: {
        word: visibleText(wordEl),
        open: picker.attrs.some((entry) => entry.name === "open"),
        options: this.page.within(picker, "data-direction-option").map((anchor) => ({
          label: visibleText(anchor),
          href: anchor.href ?? "",
        })),
      },
    };
  }

  /** The table's own column heading elements, in the order the table draws them. */
  private get headerCells(): readonly PageElement[] {
    const table = this.table;
    const head = table === undefined
      ? undefined
      : this.page.descendants(table).find((element) => element.tag === "thead");
    return this.page
      .descendants(head)
      .filter((element) => element.tag === "th" && attrOf(element, "scope") === "col");
  }

  /** The table's own columns: their words, their sort destinations and current marks. */
  get columns(): readonly ColumnHeader[] {
    return this.headerCells.map((header) => ({
      label: spokenText(header),
      href: this.page.links(header)[0]?.href ?? "",
      sort: attrOf(header, "aria-sort"),
    }));
  }

  /**
   * One row's cells, each associated with its own `th[scope=col]` by position.
   * The words read are the cell's marked value, so the phone-only label above
   * it (which a person sees only at 390 px) is never counted twice.
   */
  cellsOf(row: CollectionRow): readonly RowCell[] {
    const columns = this.columns;
    return this.page
      .descendants(row.element)
      .filter((cell) => cell.tag === "td")
      .map((cell, index) => {
        const value = this.page.within(cell, "data-field-value")[0] ?? cell;
        return {
          column: columns[index]?.label ?? "",
          text: spokenText(value),
          links: linksIn(this.page, cell),
          labels: labelsIn(this.page, cell),
          marks: marksIn(this.page, cell),
          glyph: glyphIn(value),
          markup: cell.outer,
        };
      });
  }

  /**
   * One row observed at one width and theme, the way a browser lays it out: the
   * cell the person sees above the value in each column, whether that label is
   * shown, and whether the whole pair fits the card in the initial horizontal
   * position. The card's own room is the collection table's width after its
   * padding and borders; the table's minimum is read through the served sheet,
   * so a card too narrow for that minimum is what a sideways scroll would hide.
   * The work item's kind is reported against the title link beside it.
   */
  async observe(
    row: CollectionRow,
    options: { readonly width: number; readonly theme: "light" | "dark" },
  ): Promise<CollectionObservation> {
    const measured = await browserFixture.withPage({ html: this.page.html }, options, (view) =>
      view.evaluate(
        ({ recordId, family, width }) => {
          const EPS = 0.5;
          // The Tasks document starts on the panel its entry URL chose; select
          // the List radio in this disposable document so the List panel's own
          // geometry is the one measured, whichever entry served it.
          const listRadio = document.querySelector("#view-list") as HTMLInputElement | null;
          if (listRadio !== null) listRadio.checked = true;
          const root = document.querySelector("[data-panel=task-list]") ?? document.querySelector("main") ?? document.body;
          const region = root.querySelector(`[data-collection="${family}"]`) as HTMLElement | null;
          const table = region?.querySelector("table") ?? null;
          const rowEl = root.querySelector(`[data-record-id="${CSS.escape(recordId)}"]`) as HTMLElement | null;
          const text = (el: Element | null): string => {
            if (el === null) return "";
            const clone = el.cloneNode(true) as Element;
            for (const hidden of Array.from(clone.querySelectorAll("[aria-hidden=true],svg"))) hidden.remove();
            const own = (clone.textContent ?? "").replace(/\s+/g, " ").trim();
            if (own !== "") return own.replace(/([^\s])\s*([·])/g, "$1 $2");
            const labels = Array.from(el.querySelectorAll("[aria-label]"))
              .map((one) => one.getAttribute("aria-label") ?? "")
              .filter((one) => one !== "");
            return labels.join(" ").trim();
          };
          const visible = (el: Element | null): boolean => {
            if (el === null) return false;
            const box = el.getBoundingClientRect();
            if (box.width <= 0 || box.height <= 0) return false;
            for (let node: Element | null = el; node !== null; node = node.parentElement) {
              const css = getComputedStyle(node);
              if (css.display === "none" || css.visibility === "hidden") return false;
              if (css.clipPath === "inset(50%)") return false;
              // A zero-area clip rectangle hides the text while the box still
              // measures positive, so the clip is read from the computed style.
              const clipRect = /rect\(([^)]*)\)/.exec(css.clip);
              if (clipRect !== null) {
                const parts = (clipRect[1] ?? "").split(",").map((one) => Number.parseFloat(one));
                if (parts.length === 4 && parts.every((one) => Number.isFinite(one) && one === 0)) return false;
              }
              // A zero-area box clips everything inside it: the element itself, and
              // each ancestor that hides its overflow while drawing no area of its own.
              const drawn = node === el ? box : node.getBoundingClientRect();
              const hides =
                css.overflow === "hidden" ||
                css.overflow === "clip" ||
                css.overflowX === "hidden" ||
                css.overflowX === "clip" ||
                css.overflowY === "hidden" ||
                css.overflowY === "clip";
              if (hides && (drawn.width <= 0 || drawn.height <= 0)) return false;
            }
            return true;
          };
          const rect = (el: Element | null) => {
            if (el === null) return null;
            const b = el.getBoundingClientRect();
            return { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height, width: b.width, height: b.height };
          };
          const regionRect = rect(region);
          const regionPadLeft = region === null ? 0 : Number.parseFloat(getComputedStyle(region).paddingLeft) || 0;
          const regionPadRight = region === null ? 0 : Number.parseFloat(getComputedStyle(region).paddingRight) || 0;
          const contentWidth = region === null ? 0 : region.clientWidth - regionPadLeft - regionPadRight;
          const tableMinWidth =
            table === null ? 0 : Number.parseFloat(getComputedStyle(table).minWidth) || 0;
          const tableRect = rect(table);
          const horizontalFit = table !== null && tableRect !== null && tableRect.width <= contentWidth + EPS;
          const headers = table === null ? [] : Array.from(table.querySelectorAll("thead th"));
          const labels = headers.map((one) => text(one));
          const regionBounds = region === null
            ? null
            : (() => {
                const b = region.getBoundingClientRect();
                return { left: b.x + regionPadLeft, right: b.x + region.clientWidth - regionPadRight };
              })();
          const boundsOf = (el: Element | null) => {
            let left = 0;
            let right = width;
            for (let node: Element | null = el; node !== null; node = node.parentElement) {
              const css = getComputedStyle(node);
              if (css.overflowX !== "visible" && css.display !== "inline") {
                const b = node.getBoundingClientRect();
                const pl = Number.parseFloat(css.paddingLeft) || 0;
                const pr = Number.parseFloat(css.paddingRight) || 0;
                const bl = Number.parseFloat(css.borderLeftWidth) || 0;
                const br = Number.parseFloat(css.borderRightWidth) || 0;
                left = Math.max(left, b.left + pl + bl);
                right = Math.min(right, b.right - pr - br);
              }
            }
            return { left, right };
          };
          const cells = rowEl === null ? [] : Array.from(rowEl.querySelectorAll("td"));
          const pairs = cells.map((cell, index) => {
            const value = cell.querySelector("[data-field-value]") ?? cell;
            const labelElement = cell.querySelector("[data-field]");
            const shown = labelElement !== null && visible(labelElement);
            const column = labels[index] ?? "";
            const label = shown && labelElement !== null ? text(labelElement) : column;
            const cellBox = cell.getBoundingClientRect();
            const valueBox = value.getBoundingClientRect();
            const base = boundsOf(value as Element);
            const inside = (one: { left: number; right: number }) =>
              one.left >= base.left - EPS && one.right <= base.right + EPS;
            const wraps =
              getComputedStyle(cell).overflowWrap === "anywhere" ||
              (getComputedStyle(cell) as unknown as { overflowWrap?: string }).overflowWrap === "anywhere" ||
              getComputedStyle(cell).wordBreak === "break-word";
            const cellShown = visible(cell);
            const fits =
              cellShown === false ||
              (contentWidth > 0 &&
                tableMinWidth <= contentWidth &&
                inside({ left: cellBox.left, right: cellBox.right }) &&
                (inside({ left: valueBox.left, right: valueBox.right }) || (wraps && valueBox.right <= cellBox.right + 1)));
            return {
              column,
              label,
              value: text(value),
              links: Array.from(value.querySelectorAll("a")).map((anchor) => ({
                label: text(anchor),
                href: anchor.getAttribute("href") ?? "",
              })),
              labelShown: shown,
              fits,
            };
          });
          const firstCell = cells[0] ?? null;
          const kindElement = rowEl?.querySelector("[data-item-kind]") ?? null;
          const kindCell = kindElement?.closest("td") ?? null;
          const titleAnchor = firstCell?.querySelector("a") ?? null;
          const sortLabelElement = root.querySelector("[data-sort-label]");
          const headRow = table?.querySelector("thead tr") ?? null;
          const rowElPresent = rowEl !== null;
          const rowStyle = rowEl === null ? null : getComputedStyle(rowEl);
          const rawTracks = rowStyle === null ? "" : rowStyle.gridTemplateColumns;
          const usedTracks = rawTracks === "" || rawTracks === "none"
            ? []
            : rawTracks.trim().split(/\s+/).map((one) => Number.parseFloat(one)).filter((one) => Number.isFinite(one));
          // The content's own intrinsic width, measured from a hidden copy in the
          // same parent so the element keeps its inherited type and colour rules.
          const intrinsicWidth = (el: Element | null): number => {
            if (el === null) return 0;
            const host = el.parentElement ?? el;
            const probe = el.cloneNode(true) as HTMLElement;
            probe.removeAttribute("id");
            probe.setAttribute("aria-hidden", "true");
            probe.style.position = "absolute";
            probe.style.left = "-9999px";
            probe.style.top = "0";
            probe.style.width = "max-content";
            probe.style.maxWidth = "none";
            probe.style.whiteSpace = "nowrap";
            probe.style.overflow = "visible";
            probe.style.visibility = "hidden";
            probe.style.pointerEvents = "none";
            host.appendChild(probe);
            const measured = probe.getBoundingClientRect().width;
            probe.remove();
            return measured;
          };
          // The rendered fragments one element's contents break into, line by line.
          const fragmentsOf = (el: Element | null): readonly DOMRect[] => {
            if (el === null) return [];
            const range = document.createRange();
            range.selectNodeContents(el);
            return Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
          };
          const layoutFor = (one: HTMLElement) => {
            const rowCells = Array.from(one.querySelectorAll("td"));
            const rowStyle = getComputedStyle(one);
            const raw = rowStyle.gridTemplateColumns;
            const tracks = raw === "" || raw === "none"
              ? []
              : raw.trim().split(/\s+/).map((part) => Number.parseFloat(part)).filter((part) => Number.isFinite(part));
            const rowPadX =
              (Number.parseFloat(rowStyle.paddingLeft) || 0) + (Number.parseFloat(rowStyle.paddingRight) || 0);
            const rowContentWidth = Math.max(0, one.clientWidth - rowPadX);
            const columnGap = Number.parseFloat(rowStyle.columnGap) || Number.parseFloat(rowStyle.gap) || 0;
            const laid = rowCells
              .map((cell, index) => {
                const css = getComputedStyle(cell);
                // The cell keeps the header at its own position first, so a cell
                // dropped here never shifts the later columns into a neighbour's slot.
                const column = labels[index] ?? "";
                // Then it is dropped when a person cannot see it, so a clipped cell
                // cannot stand in for the first line's leading or trailing column.
                if (!visible(cell)) return null;
                const start = Number.parseInt(css.gridColumnStart, 10) || 1;
                const endRaw = Number.parseInt(css.gridColumnEnd, 10);
                const end = css.gridColumnEnd === "-1"
                  ? tracks.length + 1
                  : Number.isFinite(endRaw)
                    ? endRaw
                    : start + 1;
                return {
                  cell,
                  column,
                  row: Number.parseInt(css.gridRowStart, 10) || 1,
                  span: [start, Math.max(start, end - 1)] as [number, number],
                  order: css.order || "0",
                };
              })
              .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
            const first = laid.length === 0 ? 1 : Math.min(...laid.map((entry) => entry.row));
            const onFirst = laid.filter((entry) => entry.row === first);
            const lead = onFirst.reduce((best, entry) => (entry.span[0] < best.span[0] ? entry : best), onFirst[0]);
            const trail = onFirst.reduce((best, entry) => (entry.span[1] > best.span[1] ? entry : best), onFirst[0]);
            const rowFields = laid
              .map((entry) => {
                const labelElement = entry.cell.querySelector("[data-field]");
                const value = entry.cell.querySelector("[data-field-value]") ?? entry.cell;
                return {
                  column: entry.column,
                  label: labelElement === null ? "" : text(labelElement),
                  labelShown: labelElement !== null && visible(labelElement),
                  value: text(value),
                  links: Array.from(value.querySelectorAll("a")).map((anchor) => ({
                    label: text(anchor),
                    href: anchor.getAttribute("href") ?? "",
                  })),
                };
              })
              .filter((field) => field.labelShown && field.label !== "");
            const leadingValue = lead === undefined
              ? null
              : lead.cell.querySelector("[data-field-value]") ?? lead.cell;
            const trailingValue = trail === undefined
              ? null
              : trail.cell.querySelector("[data-field-value]") ?? trail.cell;
            const leadingBox = lead?.cell.getBoundingClientRect() ?? null;
            const leadingFragments = fragmentsOf(leadingValue);
            const leadingWidth = leadingBox?.width ?? 0;
            const leadingLines = new Set(leadingFragments.map((r) => Math.round(r.top))).size;
            const leadingFits =
              leadingBox !== null &&
              leadingFragments.length > 0 &&
              leadingFragments.every((r) =>
                r.left >= leadingBox.left - 0.5 &&
                r.right <= leadingBox.right + 0.5 &&
                r.top >= leadingBox.top - 0.5 &&
                r.bottom <= leadingBox.bottom + 0.5);
            const leadingIntrinsicWidth = intrinsicWidth(leadingValue);
            const trailingWidth = trail?.cell.getBoundingClientRect().width ?? 0;
            const trailingIntrinsicWidth = intrinsicWidth(trailingValue);
            return {
              contentWidth: rowContentWidth,
              columnGap,
              tracks,
              cells: laid.map((entry) => ({
                column: entry.column,
                row: entry.row,
                columnSpan: entry.span,
                cssOrder: entry.order,
              })),
              firstLine: {
                leading: lead?.column ?? "",
                trailing: trail?.column ?? "",
                leadingLink: lead === undefined
                  ? undefined
                  : (() => {
                      const anchor = lead.cell.querySelector("a");
                      return anchor === null
                        ? undefined
                        : { label: text(anchor), href: anchor.getAttribute("href") ?? "" };
                    })(),
                trailingText: trail === undefined
                  ? ""
                  : text(trail.cell.querySelector("[data-field-value]") ?? trail.cell),
                leadingWidth,
                leadingIntrinsicWidth,
                leadingShrinks: leadingIntrinsicWidth > leadingWidth + 0.5,
                leadingLines,
                leadingFits,
                trailingWidth,
                trailingIntrinsicWidth,
              },
              fields: rowFields,
              labels: Array.from(one.querySelectorAll("[data-field]")).filter((item) => visible(item)).map((item) => text(item)),
            };
          };
          const rowLayouts = Array.from(root.querySelectorAll("[data-record-id]")).map((item) => layoutFor(item as HTMLElement));
          // The Tasks List's own sorting group stands before the scroll region:
          // its field choices and its native direction picker are read apart
          // from the plain headings. A family without that group keeps the
          // header-anchor reader it has always had.
          const sortGroupEl = root.querySelector("[data-sort-group]") as HTMLElement | null;
          const pickerEl = sortGroupEl?.querySelector("[data-direction-picker]") ?? null;
          const pickerValueEl = pickerEl?.querySelector("[data-direction-value]") ?? null;
          const pickerWord = (pickerValueEl === null ? "" : text(pickerValueEl)).toLowerCase();
          const pickerShown = pickerEl !== null && visible(pickerEl) && pickerValueEl !== null && visible(pickerValueEl);
          const headerForField = (field: string): string => {
            if (table === null) return "";
            const headers = Array.from(table.querySelectorAll("thead th"));
            const index = labels.indexOf(field);
            return index < 0 ? "" : headers[index]?.getAttribute("aria-sort") ?? "";
          };
          const fieldAnchors = sortGroupEl === null ? null : Array.from(sortGroupEl.querySelectorAll("a[data-sort-field]"));
          const sortLinks = fieldAnchors === null
            ? (headRow === null ? [] : Array.from(headRow.querySelectorAll("a"))).map((anchor) => {
                const header = anchor.closest("th");
                const directionElement = header?.querySelector("[data-sort-direction]") ?? null;
                const shown = visible(anchor);
                return {
                  label: text(anchor),
                  href: anchor.getAttribute("href") ?? "",
                  visible: shown,
                  reachable: shown && (anchor as HTMLElement).tabIndex >= 0,
                  direction: directionElement === null ? "" : text(directionElement),
                  directionShown: directionElement !== null && visible(directionElement),
                  selected: false,
                  sort: header?.getAttribute("aria-sort") ?? "",
                };
              })
            : fieldAnchors.map((anchor) => {
                const shown = visible(anchor);
                const selected = anchor.getAttribute("aria-current") === "true";
                return {
                  label: text(anchor),
                  href: anchor.getAttribute("href") ?? "",
                  visible: shown,
                  reachable: shown && (anchor as HTMLElement).tabIndex >= 0,
                  direction: selected ? pickerWord : "",
                  directionShown: selected && pickerShown,
                  selected,
                  sort: headerForField(text(anchor)),
                };
              });
          const sortDirection = pickerEl === null
            ? undefined
            : {
                word: pickerValueEl === null ? "" : text(pickerValueEl),
                shown: pickerShown,
                open: (pickerEl as HTMLDetailsElement).open === true,
                options: Array.from(pickerEl.querySelectorAll("a[data-direction-option]")).map((anchor) => ({
                  label: text(anchor),
                  href: anchor.getAttribute("href") ?? "",
                  visible: visible(anchor),
                })),
              };
          let meeting: Record<string, unknown> | undefined;
          const titleCellEl = firstCell;
          const primaryEl = titleCellEl?.querySelector("[data-meeting-primary]") ?? null;
          if (titleCellEl !== null && primaryEl !== null) {
            const tailEl = titleCellEl.querySelector("[data-title-tail]");
            const contextEl = titleCellEl.querySelector("[data-meeting-context]");
            const anchor = titleCellEl.querySelector("a");
            const primaryStyle = getComputedStyle(primaryEl);
            const contextStyle = contextEl === null ? null : getComputedStyle(contextEl);
            const tailStyle = tailEl === null ? null : getComputedStyle(tailEl);
            const primaryWeight = Number(primaryStyle.fontWeight) || 400;
            const secondaryWeight = contextStyle === null ? primaryWeight : Number(contextStyle.fontWeight) || 400;
            const identifiers = rowEl === null
              ? []
              : Array.from(rowEl.querySelectorAll("[data-id-suffix]")).map((one) => {
                  const box = one.getBoundingClientRect();
                  const line = (() => {
                    const range = document.createRange();
                    range.selectNodeContents(one);
                    return new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size;
                  })();
                  return { text: text(one), intact: line <= 1 && box.width > 0 };
                });
            const timeEl = rowEl?.querySelector("time") ?? null;
            const dateText = text(timeEl);
            const dateOneLine = (() => {
              if (timeEl === null) return false;
              const range = document.createRange();
              range.selectNodeContents(timeEl);
              const lines = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size;
              return lines <= 1 && timeEl.getBoundingClientRect().width > 0;
            })();
            const cellStyle = getComputedStyle(titleCellEl);
            const cellRect = titleCellEl.getBoundingClientRect();
            const pad = (Number.parseFloat(cellStyle.paddingLeft) || 0) + (Number.parseFloat(cellStyle.paddingRight) || 0);
            const titleRoomPx = cellRect.width - pad;
            const titleReflows =
              cellStyle.overflowWrap === "anywhere" ||
              cellStyle.wordBreak === "break-word" ||
              cellStyle.whiteSpace === "normal";
            const tailBounded = tailEl !== null && tailStyle?.display === "inline-block" &&
              tailStyle?.maxWidth !== "none" && tailStyle?.maxWidth !== "";
            meeting = {
              title: text(anchor),
              primary: text(primaryEl),
              secondary: contextEl === null ? "" : text(contextEl),
              secondaryOwnLine: contextEl !== null && contextStyle?.display === "block",
              primaryProminent:
                contextEl === null ||
                (primaryWeight > secondaryWeight && primaryStyle.color !== contextStyle?.color && contextStyle?.display === "block"),
              tail: tailEl === null ? "" : text(tailEl),
              identifiers,
              date: dateText,
              dateOneLine,
              titleReflows,
              tailBounded,
              titleRoomPx,
              fits: contentWidth > 0 && tableMinWidth <= contentWidth && titleRoomPx >= 80,
            };
          }
          return {
            width,
            contentWidth,
            tableMinWidth,
            horizontalFit,
            sortLabel:
              sortLabelElement === undefined || sortLabelElement === null
                ? undefined
                : { text: text(sortLabelElement), visible: visible(sortLabelElement) },
            sortGroup: {
              label: headRow?.getAttribute("aria-label") ?? "",
              links: (headRow === null ? [] : Array.from(headRow.querySelectorAll("a"))).map((anchor) => ({
                label: text(anchor),
                href: anchor.getAttribute("href") ?? "",
                sort: anchor.closest("th")?.getAttribute("aria-sort") ?? "",
              })),
            },
            pairs,
            kind:
              kindElement === null
                ? undefined
                : {
                    text: text(kindElement),
                    visible: visible(kindElement),
                    sameCell: titleCellEl !== null && kindCell === titleCellEl,
                    beneathTitle:
                      titleCellEl !== null &&
                      titleAnchor !== null &&
                      kindCell === titleCellEl &&
                      kindElement !== titleAnchor &&
                      titleAnchor.contains(kindElement) === false &&
                      titleCellEl.contains(kindElement),
                  },
            sortLinks,
            sortDirection,
            rows: rowLayouts.length === 0 && rowEl !== null ? [layoutFor(rowEl)] : rowLayouts,
            meeting,
          };
        },
        { recordId: row.id, family: this.collection, width: options.width },
      ),
    );
    return { ...measured, theme: options.theme } as CollectionObservation;
  }
}

const browserFixture = browserStyles();

/** Read one workspace collection page, `/tasks`, `/items` or `/meetings`. */
export function readCollection(html: string, collection: string): CollectionPage {
  return new CollectionPage(html, collection);
}

/** Read one Due page. */
export function readDue(html: string): DuePage {
  return new DuePage(html);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * One Search result row: the family that draws it, the stored id it states, the
 * fields a person reads beside their labels and the anchors inside the row.
 * A passage row names its meeting, transcript, source and passage separately,
 * so a hit is identified by all four where one passage id is shared.
 */
export class SearchHit {
  readonly page: Page;
  readonly element: PageElement;
  readonly row: CollectionRow;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
    this.row = new CollectionRow(page, element);
  }

  /** The stored id of the record or passage this row states. */
  get id(): string {
    return attrOf(this.element, "data-record-id");
  }

  /** The family key the row is marked with, such as `tasks` or `passages`. */
  get family(): string {
    return attrOf(this.element, "data-search-record");
  }

  /** The row's own stored meeting id, or "" for a record row. */
  get meetingId(): string {
    return attrOf(this.element, "data-meeting-id");
  }

  /** The row's own stored transcript id, or "" for a record row. */
  get transcriptId(): string {
    return attrOf(this.element, "data-transcript-id");
  }

  /** The row's own stored source id, or "" for a record row. */
  get sourceId(): string {
    return attrOf(this.element, "data-source-id");
  }

  /** The row's own stored passage id, or "" for a record row. */
  get passageId(): string {
    return attrOf(this.element, "data-passage-id");
  }

  /** The row's own raw markup, for the escaping checks that read the bytes emitted. */
  get outer(): string {
    return this.element.outer;
  }

  /** Every anchor inside this row alone, in document order. */
  get links(): readonly CollectionLink[] {
    return linksIn(this.page, this.element);
  }

  /** The one anchor labelled exactly `label` in this row, if it exists. */
  link(label: string): CollectionLink | undefined {
    const found = this.links.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The field a person reads beside that label, read inside this row alone. */
  field(label: string): RowCell | undefined {
    const found = this.row.field(label);
    if (found !== undefined) return found;
    // A row may carry a value marked with its field name but no visible label
    // (an unresolved passage's plain filename). The label is the mark's value,
    // and the row it sits in is the scope, so no other row's value answers.
    const values = this.page
      .within(this.element, "data-field-value")
      .filter((element) => attrOf(element, "data-field-value") === label);
    if (values.length !== 1) return undefined;
    const value = values[0];
    return {
      column: label,
      text: spokenText(value),
      links: linksIn(this.page, value),
      labels: labelsIn(this.page, value),
      marks: marksIn(this.page, value),
      glyph: glyphIn(value),
      markup: value.outer,
    };
  }

  /** The record's title: its first anchor's words, or its first field's value. */
  get title(): string {
    return this.row.title;
  }

  /** The row's first anchor destination, which is the record's detail page. */
  get href(): string {
    return this.links[0]?.href ?? "";
  }
}

/** One Search result group: its family key, heading, count caption, actions and rows. */
export class SearchGroup {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The family key the section is marked with, such as `tasks` or `passages`. */
  get key(): string {
    return attrOf(this.element, "data-search-group");
  }

  /** The heading a person reads over the group. */
  get title(): string {
    return visibleText(this.page.descendants(this.element).find((element) => element.tag === "h2"));
  }

  /** The count caption beside the heading, such as `Showing 20 of 21`. */
  get range(): string {
    const captions = this.page
      .within(this.element, "data-search-range")
      .filter((element) => attrOf(element, "data-search-range") === this.key);
    return visibleText(captions.length === 1 ? captions[0] : undefined);
  }

  /** The shown count the caption states, or -1 when it states none. */
  get shown(): number {
    return Number(/^Showing (\d+) of \d+$/.exec(this.range)?.[1] ?? NaN);
  }

  /** The total count the caption states, or -1 when it states none. */
  get total(): number {
    return Number(/^Showing \d+ of (\d+)$/.exec(this.range)?.[1] ?? NaN);
  }

  /** The creation and start actions this group offers above its rows, in order. */
  get actions(): readonly CollectionLink[] {
    const scopes = this.page
      .within(this.element, "data-search-actions")
      .filter((element) => attrOf(element, "data-search-actions") === this.key);
    const scope = scopes.length === 1 ? scopes[0] : undefined;
    if (scope === undefined) return [];
    return linksIn(this.page, scope);
  }

  /** Every result row this group draws, in document order. */
  get rows(): readonly SearchHit[] {
    return this.page
      .within(this.element, "data-row")
      .map((element) => new SearchHit(this.page, element));
  }

  /** The one row carrying that stored id inside this group, if it exists. */
  row(id: string): SearchHit | undefined {
    const found = this.rows.filter((entry) => entry.id === id);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one passage row a person finds under those four stored ids. */
  passage(ids: { readonly meetingId: string; readonly transcriptId: string; readonly sourceId: string; readonly passageId: string }): SearchHit | undefined {
    const found = this.rows.filter(
      (entry) =>
        entry.meetingId === ids.meetingId &&
        entry.transcriptId === ids.transcriptId &&
        entry.sourceId === ids.sourceId &&
        entry.passageId === ids.passageId,
    );
    return found.length === 1 ? found[0] : undefined;
  }
}

/** The Search page as a person reads it: the form, the guidance and the groups. */
export class SearchPage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** The search form element, or undefined when the document carries none. */
  private get form(): PageElement | undefined {
    return this.page.withAttr("data-search-form")[0];
  }

  /** The form's own action, or "" when the document carries no form. */
  get formAction(): string {
    return attrOf(this.form, "action");
  }

  /** The form's own method, lowercased. */
  get formMethod(): string {
    return attrOf(this.form, "method").toLowerCase();
  }

  /** The query control's value: the submitted query a person sees. */
  get query(): string {
    return attrOf(this.page.withAttr("data-search-query")[0], "value");
  }

  /** The words of the label associated with the query control. */
  get queryLabel(): string {
    const control = this.page.withAttr("data-search-query")[0];
    const id = attrOf(control, "id");
    if (id === "") return "";
    const labels = this.page.descendants(this.form).filter((element) => element.tag === "label");
    return visibleText(labels.find((element) => attrOf(element, "for") === id));
  }

  /** The submit button's visible words, or "". */
  get submitLabel(): string {
    return visibleText(
      this.page.descendants(this.form).find((element) => element.tag === "button" && attrOf(element, "type") === "submit"),
    );
  }

  /** The guidance shown while the query is blank, or "" when it is not shown. */
  get prompt(): string {
    return visibleText(this.page.withAttr("data-search-prompt")[0]);
  }

  /** The no-results sentence, or "" when the query matched something. */
  get noResults(): string {
    return visibleText(this.page.withAttr("data-search-empty")[0]);
  }

  /** Every result group the document draws, in document order. */
  get groups(): readonly SearchGroup[] {
    return this.page.withAttr("data-search-group").map((element) => new SearchGroup(this.page, element));
  }

  /** The headings of the groups, in document order. */
  get headings(): readonly string[] {
    return this.groups.map((group) => group.title);
  }

  /** The one group a person finds under that heading, if it exists. */
  group(title: string): SearchGroup | undefined {
    const found = this.groups.filter((entry) => entry.title === title);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one group marked with that family key, if it exists. */
  groupByKey(key: string): SearchGroup | undefined {
    const found = this.groups.filter((entry) => entry.key === key);
    return found.length === 1 ? found[0] : undefined;
  }

  /** Every anchor inside the result groups alone, in document order. */
  get resultLinks(): readonly CollectionLink[] {
    return this.groups.flatMap((group) => group.rows.flatMap((row) => row.links));
  }
}

// ---------------------------------------------------------------------------
// Archived
// ---------------------------------------------------------------------------

/**
 * One Archived discovery row: the family it sits under, its stored id, its
 * detail link and its three separate explanations. The explanation, the
 * restoration guidance and the ancestry chain each keep their own scope, so a
 * reader can tell why a record is hidden even when the same ancestor href
 * occurs in all three.
 */
export class ArchivedRow {
  readonly page: Page;
  readonly element: PageElement;
  readonly row: CollectionRow;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
    this.row = new CollectionRow(page, element);
  }

  /** The stored id of the archived record this row draws. */
  get id(): string {
    return attrOf(this.element, "data-record-id");
  }

  /** The family key the row is marked with, such as `tasks` or `meetings`. */
  get family(): string {
    return attrOf(this.element, "data-archive-record");
  }

  /** The row's own raw markup, for the escaping checks that read the bytes emitted. */
  get outer(): string {
    return this.element.outer;
  }

  /** The record's title, read from its own title anchor. */
  get title(): string {
    return this.row.title;
  }

  /** The record's own detail destination, read from its title anchor. */
  get href(): string {
    return this.row.href;
  }

  /** Every anchor inside this row alone, in document order. */
  get links(): readonly CollectionLink[] {
    return linksIn(this.page, this.element);
  }

  /** The one anchor labelled exactly `label` in this row, if it exists. */
  link(label: string): CollectionLink | undefined {
    const found = this.links.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The first archived ancestor's sentence, read from its own scope. */
  get explanation(): string {
    return visibleText(this.scope("data-archive-explanation"));
  }

  /** The restoration guidance, read from its own scope. */
  get restoration(): string {
    return visibleText(this.scope("data-archive-restoration"));
  }

  /** The complete ancestry chain, read from its own scope. */
  get chain(): string {
    return visibleText(this.scope("data-archive-chain"));
  }

  /** The one marked scope inside this row, or undefined when the row omits it. */
  private scope(name: string): PageElement | undefined {
    const found = this.page.within(this.element, name);
    return found.length === 1 ? found[0] : undefined;
  }

  /** Every anchor of one explanation scope, in document order. */
  linksOf(name: "explanation" | "restoration" | "chain"): readonly CollectionLink[] {
    return linksIn(this.page, this.scope(`data-archive-${name}`));
  }

  /** The date this row displays, read from the row's own `time` element. */
  get date(): string {
    return this.row.date;
  }

  /** The stored day this row's `time` element carries, or "". */
  get datetime(): string {
    return this.row.datetime;
  }
}

/** One Archived family list: the heading over it and the rows it draws. */
export class ArchivedGroup {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
  }

  /** The family key the list is marked with. */
  get key(): string {
    return attrOf(this.element, "data-archive-list");
  }

  /** The heading a person reads over the list, from its enclosing section. */
  get title(): string {
    const section = [...this.element.ancestors].reverse().find((element) => element.tag === "section");
    return visibleText(this.page.descendants(section).find((element) => element.tag === "h2"));
  }

  /** Every archived row this family draws, in document order. */
  get rows(): readonly ArchivedRow[] {
    return this.page
      .within(this.element, "data-row")
      .map((element) => new ArchivedRow(this.page, element));
  }

  /** The one row carrying that stored id inside this family, if it exists. */
  row(id: string): ArchivedRow | undefined {
    const found = this.rows.filter((entry) => entry.id === id);
    return found.length === 1 ? found[0] : undefined;
  }
}

/** The Archived page as a person reads it: the family lists, rows or empty state. */
export class ArchivedPage {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** Every family list the page draws, in document order. */
  get groups(): readonly ArchivedGroup[] {
    return this.page.withAttr("data-archive-list").map((element) => new ArchivedGroup(this.page, element));
  }

  /** The headings of the family lists, in document order. */
  get headings(): readonly string[] {
    return this.groups.map((group) => group.title);
  }

  /** The one family list a person finds under that heading, if it exists. */
  group(title: string): ArchivedGroup | undefined {
    const found = this.groups.filter((entry) => entry.title === title);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one family list marked with that key, if it exists. */
  groupByKey(key: string): ArchivedGroup | undefined {
    const found = this.groups.filter((entry) => entry.key === key);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The one archived row with those stored ids, if the page draws it once. */
  row(family: string, id: string): ArchivedRow | undefined {
    return this.groupByKey(family)?.row(id);
  }

  /** The empty sentence the page shows instead of lists, or "". */
  get empty(): string {
    return visibleText(this.page.withAttr("data-archive-empty")[0]);
  }

  /** The empty state's own next-step anchor. */
  get emptyAction(): CollectionLink | undefined {
    const scope = this.page.withAttr("data-archive-empty")[0];
    const found = linksIn(this.page, scope);
    return found.length === 1 ? found[0] : undefined;
  }
}

/** Read one Search page, `/search` or the standalone Passages section. */
export function readSearch(html: string): SearchPage {
  return new SearchPage(html);
}

/** Read one Archived page, `/archived`. */
export function readArchived(html: string): ArchivedPage {
  return new ArchivedPage(html);
}
