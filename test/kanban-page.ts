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
import {
  attrOf,
  Page,
  readDisclosure,
  visibleText,
  type Disclosure,
  type PageElement,
} from "./page-reader.ts";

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
}

/** One card: its face, its disclosed facts and its own move form. */
export interface BoardCard {
  /** The stored task id, decoded. */
  readonly id: string;
  /** The title's own words, decoded, as the face prints them. */
  readonly title: string;
  /** The destination the title links to. */
  readonly href: string;
  /** The plain priority words on the face. */
  readonly priority: string;
  /** The stored owner on the face, or "" when the face shows none. */
  readonly owner: string;
  /** The readable date on the face, or "" when the task is not dated. */
  readonly date: string;
  /** The machine-readable day of the face date, or "". */
  readonly day: string;
  /** The attention badge's words on the face, or "". */
  readonly attention: string;
  /** The `Task options` disclosure: its summary text and open state. */
  readonly options: Disclosure | undefined;
  /** The disclosed ancestry and missing facts, by their marked names. */
  readonly facts: ReadonlyMap<string, string>;
  /** The move form in this card's own disclosure, or undefined. */
  readonly move: MoveForm | undefined;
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
  /** The picker's summary text, such as `Scope: Project · Pricing`. */
  readonly picker: string;
  /** True when the picker is open on arrival. */
  readonly pickerOpen: boolean;
  /** The grouped scope links the picker offers: their words, destinations and current mark. */
  readonly scopes: readonly { readonly label: string; readonly href: string; readonly current: boolean }[];
  /** The scope-wide `Add task` destination from the toolbar, or "". */
  readonly addTask: string;
  /** The lanes, in document order. */
  readonly lanes: readonly BoardLane[];
}

/** The disclosure element a card carries, found inside that card only. */
function optionsElement(page: Page, card: PageElement): PageElement | undefined {
  return page.within(card, "data-disclosure").find((one) => attrOf(one, "data-disclosure") === "options");
}

/** The one element carrying a marked field inside a scope. */
function fieldElement(page: Page, scope: PageElement, name: string): PageElement | undefined {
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
  };
}

/** Read one card's face and its disclosed options. */
function cardOf(page: Page, element: PageElement): BoardCard {
  const face = fieldElement(page, element, "face") ?? element;
  const title = fieldElement(page, face, "title");
  const anchor = page.links(title)[0];
  const options = optionsElement(page, element);
  const form = options === undefined ? undefined : page.within(options, "data-form")[0];
  const facts = new Map<string, string>();
  for (const field of page.within(options, "data-field")) {
    facts.set(attrOf(field, "data-field"), visibleText(field));
  }
  return {
    id: attrOf(element, "data-record-id"),
    title: visibleText(title),
    href: anchor?.href ?? "",
    priority: visibleText(fieldElement(page, face, "priority")),
    owner: visibleText(fieldElement(page, face, "owner")),
    date: visibleText(fieldElement(page, face, "date")),
    day: attrOf(page.descendants(fieldElement(page, face, "date")).find((one) => one.tag === "time"), "datetime"),
    attention: visibleText(page.within(fieldElement(page, face, "date"), "data-tone")[0]),
    options: readDisclosure(page, options),
    facts,
    move: form === undefined ? undefined : moveFormOf(page, form),
    outer: element.outer,
    faceOuter: face.outer,
  };
}

/** Read one lane: its counted heading, its kind and its own cards. */
function laneOf(page: Page, element: PageElement): BoardLane {
  const heading = fieldElement(page, element, "lane-heading");
  const text = visibleText(heading);
  const at = text.lastIndexOf(" ");
  const name = at < 0 ? text : text.slice(0, at);
  const displayed = at < 0 ? "" : text.slice(at + 1);
  return {
    kind: attrOf(element, "data-lane"),
    name,
    count: /^\d+$/.test(displayed) ? Number(displayed) : Number.NaN,
    cards: page.within(element, "data-row").map((card) => cardOf(page, card)),
    outer: element.outer,
  };
}

/** Read one rendered board page. */
export function readKanban(html: string): KanbanPage {
  const page = new Page(html);
  const toolbar = page.withAttr("data-board-toolbar")[0];
  const pickerElement =
    toolbar === undefined ? undefined : page.within(toolbar, "data-disclosure")[0];
  const picker = readDisclosure(page, pickerElement);
  const addTask =
    toolbar === undefined
      ? ""
      : page.links(toolbar).find((anchor) => visibleText(anchor) === "Add task")?.href ?? "";
  return {
    page,
    picker: picker?.summary ?? "",
    pickerOpen: picker?.open ?? false,
    scopes: page
      .within(pickerElement, "data-action")
      .map((anchor) => ({
        label: visibleText(anchor),
        href: anchor.href ?? "",
        current: attrOf(anchor, "aria-current") === "page",
      })),
    addTask,
    lanes: page.withAttr("data-lane").map((element) => laneOf(page, element)),
  };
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
