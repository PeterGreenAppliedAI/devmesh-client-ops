/**
 * Reading a chooser and a form the way a person does: the destinations a
 * chooser offers, and every control of a form with the label, the group, the
 * value and the correction message that belongs to it.
 *
 * Nothing here reads a class name or a page position. The chooser marks its
 * choices and its prerequisite paragraphs, and every form marks its own `form`
 * element; from there the reader follows the relationships the HTML already
 * carries: a `label[for]` matched against the control's own `id`, the
 * `fieldset`/`legend` a control sits inside, the `name`/`value` pairs a browser
 * would submit, an option's `value` beside the words it shows and the
 * `selected` mark, and every `aria-describedby` token resolved to its own
 * message element. A restyle reads the same; a lost part fails the assertion
 * that wanted it.
 */
import {
  attrOf,
  decodeText,
  Page,
  visibleText,
  type PageElement,
} from "./page-reader.ts";

/** One anchor as a person reads it: its whole visible name and its destination. */
export interface ChooserLink {
  readonly label: string;
  readonly href: string;
}

/**
 * One offered choice with the list it sits in: the list item that holds the
 * link a person clicks, and the list around that item. A chooser that offers
 * its engagements as list rows reports both; a chooser that offers an anchor
 * loose in a paragraph reports neither, so a test can tell the two apart.
 */
export interface ChooserRow {
  readonly choice: ChooserLink;
  /** The nearest list item around the link, or undefined when it sits outside one. */
  readonly item: PageElement | undefined;
  /** The nearest list around that item, or undefined when the item sits outside one. */
  readonly list: PageElement | undefined;
}

/** One prerequisite paragraph: its sentence and the next-step link it offers. */
export interface ChooserPrerequisite {
  readonly sentence: string;
  readonly links: readonly ChooserLink[];
}

/** A workspace Add chooser: its heading, its engagement choices and its prerequisites. */
export class Chooser {
  readonly page: Page;

  constructor(html: string) {
    this.page = new Page(html);
  }

  /** The heading the chooser shows above its engagement choices, or "". */
  get heading(): string {
    const main = this.page.elements.find((element) => element.tag === "main");
    const scoped = main === undefined
      ? this.page.elements
      : [main, ...this.page.descendants(main)];
    return visibleText(scoped.find((element) => element.tag === "h2"));
  }

  /** Every engagement choice in the order the page offers them. */
  get choices(): readonly ChooserLink[] {
    return this.page.withAttr("data-chooser-choice").flatMap((row) =>
      this.page.links(row).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" })),
    );
  }

  /**
   * Every offered choice with the list item and the list that hold it, in
   * document order, read from the marked row around each link and the
   * parentage the parsed document already carries.
   */
  get choiceRows(): readonly ChooserRow[] {
    return this.page.withAttr("data-chooser-choice").flatMap((row) =>
      this.page.links(row).map((anchor) => {
        const item = [...anchor.ancestors].reverse().find((element) => element.tag === "li");
        const list = item === undefined
          ? undefined
          : [...item.ancestors].reverse().find((element) => element.tag === "ul" || element.tag === "ol");
        return {
          choice: { label: visibleText(anchor), href: anchor.href ?? "" },
          item,
          list,
        };
      }),
    );
  }

  /** The choice a person finds under exactly those words, if the page offers it. */
  choice(label: string): ChooserLink | undefined {
    const found = this.choices.filter((entry) => entry.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The offered destination the page links, if it offers it. */
  choiceTo(href: string): ChooserLink | undefined {
    const found = this.choices.filter((entry) => entry.href === href);
    return found.length === 1 ? found[0] : undefined;
  }

  /** Every prerequisite paragraph the page shows, in document order. */
  get prerequisites(): readonly ChooserPrerequisite[] {
    return this.page.withAttr("data-chooser-prerequisite").map((paragraph) => {
      const links = this.page.links(paragraph).map((anchor) => ({
        label: visibleText(anchor),
        href: anchor.href ?? "",
      }));
      let sentence = visibleText(paragraph);
      for (const link of links) {
        if (link.label !== "" && sentence.endsWith(link.label)) {
          sentence = sentence.slice(0, sentence.length - link.label.length).trim();
        }
      }
      return { sentence, links };
    });
  }

  /** The prerequisite sentences the page states, in document order. */
  get sentences(): readonly string[] {
    return this.prerequisites
      .map((entry) => entry.sentence)
      .filter((sentence) => sentence !== "");
  }

  /** Every next-step link a prerequisite paragraph offers, in document order. */
  get prerequisiteLinks(): readonly ChooserLink[] {
    return this.prerequisites.flatMap((entry) => entry.links);
  }
}

/** One option a select offers: the value it submits, its words and its mark. */
export interface FormChoice {
  readonly value: string;
  readonly label: string;
  readonly selected: boolean;
}

/** One submitted control of a form, read through the relationships it carries. */
export interface FormControl {
  readonly name: string;
  readonly id: string;
  /** The words of the label associated with it, or "" when it carries none. */
  readonly label: string;
  /** The control's own kind: `text`, `date`, `hidden`, `textarea`, `select`, `file`. */
  readonly type: string;
  readonly required: boolean;
  readonly hidden: boolean;
  /** True when the label ends with the optional marker. */
  readonly optional: boolean;
  /** The value a browser submits now: an input's value, a textarea's text, a select's chosen option. */
  readonly value: string;
  /** True when the control carries no submitted value of its own (a file control). */
  readonly noValue: boolean;
  /**
   * True when a browser submits the control: it carries no `disabled` mark of
   * its own and sits in no disabled enclosing fieldset, which disables every
   * control inside it just as the attribute does on the control itself.
   */
  readonly enabled: boolean;
  /** Every option the control offers, in document order; empty for a non-select. */
  readonly choices: readonly FormChoice[];
  /** True when the control is marked invalid. */
  readonly invalid: boolean;
  /** Every `aria-describedby` token on the control, in order. */
  readonly describedBy: readonly string[];
  /** The message each `aria-describedby` token resolves to, in order. */
  readonly messages: readonly string[];
  /**
   * Every inline correction the page shows for this control, in document
   * order. Each error paragraph is marked with the field it names where it is
   * rendered, so this list finds a correction whether or not the control
   * refers to it: a visible copy that no control describes is still read, and
   * so is a control that lost its `aria-describedby`.
   */
  readonly inlineErrors: readonly string[];
  /** The legend of the fieldset the control sits in, or "" outside one. */
  readonly legend: string;
  readonly element: PageElement;
}

/** One fieldset of a form: its legend, its guidance and its controls in order. */
export interface FormFieldGroup {
  readonly legend: string;
  readonly guidance: string;
  readonly controls: readonly FormControl[];
}

/** One rendered form: its submission destination, its controls, its groups and its alert. */
export class FormPage {
  readonly page: Page;
  readonly element: PageElement;

  constructor(page: Page, element: PageElement) {
    this.page = page;
    this.element = element;
    // Every correction the page shows beside a control is marked with the field
    // it names where the renderer emits it, and every marked control carries
    // one. Read once here, so any suite that reads a refusal through this
    // reader checks the invariant on the page it is looking at: a visible copy
    // of a summary-only reason beside a control, or a correction left beside a
    // control the page does not mark, fails the read itself.
    this.checkCorrections();
  }

  /**
   * True when the page's inline corrections and its invalid marks agree: every
   * correction names a control the page marks invalid, and every visible
   * control the page marks invalid shows its correction beside it.
   */
  private checkCorrections(): void {
    const blocks = this.page
      .withAttr("data-field-errors")
      .map((block) => attrOf(block, "data-field-errors"));
    for (const name of new Set(blocks)) {
      if (name === "") continue;
      const controls = this.controls.filter((control) => control.name === name && !control.hidden);
      if (controls.length === 0) {
        throw new Error(`the page shows a correction for ${name}, which is no visible control of this form`);
      }
      if (!controls.some((control) => control.invalid)) {
        throw new Error(`the page shows a correction beside ${name} without marking it invalid`);
      }
    }
    for (const control of this.controls) {
      if (!control.invalid || control.hidden) continue;
      if (control.inlineErrors.length === 0) {
        throw new Error(`the page marks ${control.name} invalid but shows no correction beside it`);
      }
    }
  }

  /** The destination the form posts to. */
  get action(): string {
    return attrOf(this.element, "action");
  }

  /** The method the form states, lowercased. */
  get method(): string {
    return attrOf(this.element, "method").toLowerCase();
  }

  /** The encoding the form states, or "" for a browser's url-encoded default. */
  get enctype(): string {
    return attrOf(this.element, "enctype");
  }

  /** The form's one submit button's visible words, or "" unless it renders exactly one. */
  get submitLabel(): string {
    const buttons = this.page
      .descendants(this.element)
      .filter((child) => child.tag === "button" && attrOf(child, "type") === "submit");
    return buttons.length === 1 ? visibleText(buttons[0]) : "";
  }

  /** Every control element of the form, named or not, hidden ones included, in document order. */
  private get elements(): readonly PageElement[] {
    return this.page
      .descendants(this.element)
      .filter((child) => ["input", "textarea", "select"].includes(child.tag));
  }

  /** The label element associated with a control's own id. */
  private labelOf(control: PageElement): PageElement | undefined {
    const id = attrOf(control, "id");
    const labels = this.page.descendants(this.element).filter((child) => child.tag === "label");
    const matching = id === "" ? undefined : labels.find((label) => attrOf(label, "for") === id);
    return matching ?? labels.find((label) => this.page.descendants(label).includes(control));
  }

  /** The legend of the fieldset enclosing a control, or "". */
  private legendOf(control: PageElement): string {    const fieldset = [...control.ancestors]
      .reverse()
      .find((ancestor) => ancestor.tag === "fieldset" && this.page.descendants(this.element).includes(ancestor));
    const legend = fieldset === undefined
      ? undefined
      : this.page.descendants(fieldset).find((child) => child.tag === "legend");
    return visibleText(legend);
  }

  /** A textarea's submitted text: its raw contents, decoded once, less the newline HTML eats. */
  private textareaValue(control: PageElement): string {
    const outer = control.outer;
    const open = outer.indexOf(">");
    const close = outer.lastIndexOf("</");
    const raw = open < 0 || close <= open ? "" : outer.slice(open + 1, close);
    const text = decodeText(raw);
    // A browser discards exactly one line feed immediately after the opening
    // tag; the renderer emits one extra for a value that starts with a break.
    return text.startsWith("\n") ? text.slice(1) : text;
  }

  /** Every named control of the form, hidden ones included, in document order. */
  get controls(): readonly FormControl[] {
    return this.allControls.filter((control) => control.name !== "");
  }

  /**
   * Every control the form renders, named or unnamed, hidden ones included, in
   * document order. An unnamed control is never submitted by a browser; it is
   * read here so a suite can say which indication it is and that it is
   * disabled, without mistaking any other control for it.
   */
  get allControls(): readonly FormControl[] {
    return this.elements.map((element) => {
      const type = element.tag === "input"
        ? (attrOf(element, "type") || "text").toLowerCase()
        : element.tag;
      const choices = element.tag === "select"
        ? this.page
            .descendants(element)
            .filter((child) => child.tag === "option")
            .map((option) => ({
              value: attrOf(option, "value"),
              label: visibleText(option),
              selected: option.attrs.some((entry) => entry.name === "selected"),
            }))
        : [];
      const chosen = choices.find((option) => option.selected);
      const value = element.tag === "select"
        ? chosen?.value ?? choices[0]?.value ?? ""
        : element.tag === "textarea"
          ? this.textareaValue(element)
          : attrOf(element, "value");
      const disabled =
        element.attrs.some((entry) => entry.name === "disabled") ||
        element.ancestors.some((ancestor) => ancestor.attrs.some((entry) => entry.name === "disabled"));
      const label = visibleText(this.labelOf(element));
      const describedBy = (attrOf(element, "aria-describedby") || "").split(/\s+/).filter((token) => token !== "");
      return {
        name: attrOf(element, "name"),
        id: attrOf(element, "id"),
        label,
        type,
        required: element.attrs.some((entry) => entry.name === "required"),
        hidden: type === "hidden",
        optional: label.endsWith("(optional)"),
        value,
        noValue: type === "file",
        enabled: !disabled,
        choices,
        invalid: attrOf(element, "aria-invalid") === "true",
        describedBy,
        messages: describedBy.map((token) => visibleText(this.page.byId(token))),
        inlineErrors: this.inlineErrorsFor(attrOf(element, "name")),
        legend: this.legendOf(element),
        element,
      };
    });
  }

  /** The one control carrying that submitted name, if the form renders it once. */
  control(name: string): FormControl | undefined {
    const found = this.controls.filter((control) => control.name === name);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The control a person finds under those words, if the form renders it once. */
  controlLabeled(label: string): FormControl | undefined {
    const found = this.controls.filter((control) => control.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The visible control carrying that submitted name, if it renders once. */
  visible(name: string): FormControl | undefined {
    const found = this.controls.filter((control) => control.name === name && !control.hidden);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The rendered value a browser submits under that name, or "". */
  value(name: string): string {
    return this.control(name)?.value ?? "";
  }

  /** Every rendered name/value pair in document order, ready to resubmit. */
  get values(): Readonly<Record<string, string>> {
    const submitted: Record<string, string> = {};
    for (const control of this.controls) {
      if (control.noValue || !control.enabled) continue;
      submitted[control.name] = control.value;
    }
    return submitted;
  }

  /** Every control the form renders outside any fieldset, in document order. */
  get outsideGroups(): readonly FormControl[] {
    return this.controls.filter((control) => control.legend === "" && !control.hidden);
  }

  /** Every fieldset of the form, by legend, with its controls in document order. */
  get groups(): readonly FormFieldGroup[] {
    const fieldsets = this.page
      .descendants(this.element)
      .filter((child) => child.tag === "fieldset");
    return fieldsets.map((fieldset) => {
      const legendElement = this.page.descendants(fieldset).find((child) => child.tag === "legend");
      // The group's guidance paragraph is marked in the shared renderer, so the
      // reader finds it inside its own fieldset without reading a class name.
      const guidance = this.page.descendants(fieldset).find((child) =>
        child.attrs.some((entry) => entry.name === "data-group-guidance"),
      );
      return {
        legend: visibleText(legendElement),
        guidance: visibleText(guidance),
        controls: this.controls.filter((control) => control.element.ancestors.includes(fieldset)),
      };
    });
  }

  /** The legends of the form's groups, top to bottom. */
  get legends(): readonly string[] {
    return this.groups.map((group) => group.legend);
  }

  /** The controls a person finds under that legend, in document order. */
  controlsIn(legend: string): readonly FormControl[] {
    const found = this.groups.filter((group) => group.legend === legend);
    return found.length === 1 ? found[0].controls : [];
  }

  /** The control a person finds under that legend and those label words, if unique. */
  controlIn(legend: string, label: string): FormControl | undefined {
    const found = this.controlsIn(legend).filter((control) => control.label === label);
    return found.length === 1 ? found[0] : undefined;
  }

  /** The first message a control's own description names, or "". */
  message(name: string): string {
    return this.control(name)?.messages[0] ?? "";
  }

  /** The form's one alert, as the words a person reads. */
  get alert(): string {
    return visibleText(this.page.elements.find((element) => attrOf(element, "role") === "alert"));
  }

  /** Every problem the alert lists, in order. */
  get alertItems(): readonly string[] {
    const alert = this.page.elements.find((element) => attrOf(element, "role") === "alert");
    return this.page
      .descendants(alert)
      .filter((child) => child.tag === "li")
      .map((child) => visibleText(child));
  }

  /** The message element carrying that id, as a person reads it, or "". */
  messageWithId(id: string): string {
    return visibleText(this.page.byId(id));
  }

  /**
   * The inline corrections the page shows for one submitted name, in document
   * order. Each correction is found by the mark the renderer puts on the
   * element that carries it, so a correction no control refers to is still
   * read here: this is the check that a summary-only problem leaves no visible
   * copy beside a control.
   */
  inlineErrorsFor(name: string): readonly string[] {
    if (name === "") return [];
    return this.page
      .having("data-field-errors", name)
      .map((element) => visibleText(element))
      .filter((text) => text !== "");
  }

  /** The inline corrections a control's own name carries on the page. */
  inlineErrors(name: string): readonly string[] {
    return this.inlineErrorsFor(name);
  }

  /**
   * Every submitted name the page shows an inline correction for, once each, in
   * document order. Comparing this with the names of the controls marked
   * invalid is the invariant that no correction is shown beside a control the
   * page does not mark, and no marked control is left without its correction.
   */
  get inlineErrorFields(): readonly string[] {
    const names = this.page.withAttr("data-field-errors").map((block) => attrOf(block, "data-field-errors"));
    return names.filter((name, index) => name !== "" && names.indexOf(name) === index);
  }

  /** The form's own raw markup, for the escaping checks that read the bytes emitted. */
  get outer(): string {
    return this.element.outer;
  }
}

/** A rendered document: its markup as a string, or an object carrying it. */
export type RenderedPage = string | Page | { readonly html: string };

/** One document's markup, whether it was handed over as text or as a page. */
function markupOf(page: RenderedPage): string {
  return typeof page === "string" ? page : page.html;
}

/** Read one workspace Add chooser: its offered engagement choices and prerequisites. */
export function readChooser(page: RenderedPage): Chooser {
  return new Chooser(markupOf(page));
}

/** Read the one form of a page, which must carry exactly one form element. */
export function readForm(page: RenderedPage): FormPage {
  const parsed = page instanceof Page ? page : new Page(markupOf(page));
  const forms = parsed.elements.filter((element) => element.tag === "form");
  if (forms.length === 0) {
    throw new Error("the page carries no form");
  }
  if (forms.length > 1) {
    throw new Error(`the page carries ${forms.length} forms, never a nested one`);
  }
  return new FormPage(parsed, forms[0]);
}

/**
 * Read the multipart import form of a page that may serve more than one form:
 * an archived correction page can carry a Restore form beside it. The import
 * form is the one that states `multipart/form-data` and carries a file control,
 * which is exactly the shape `renderForm` gives the transcript source form; a
 * page with none fails here, and a page with two is ambiguous.
 */
export function readImportForm(page: RenderedPage): FormPage {
  const parsed = page instanceof Page ? page : new Page(markupOf(page));
  const forms = parsed.elements.filter((element) => element.tag === "form");
  const importForms = forms.filter((element) => {
    const enctype = attrOf(element, "enctype").toLowerCase();
    if (!enctype.includes("multipart/form-data")) return false;
    return parsed
      .descendants(element)
      .some((child) => child.tag === "input" && attrOf(child, "type").toLowerCase() === "file");
  });
  if (importForms.length === 0) {
    throw new Error("the page carries no multipart import form");
  }
  if (importForms.length > 1) {
    throw new Error(`the page carries ${importForms.length} multipart import forms, never more than one`);
  }
  return new FormPage(parsed, importForms[0]);
}
