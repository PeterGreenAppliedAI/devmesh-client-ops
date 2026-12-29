/**
 * Server-rendered HTML helpers shared by every page: escaping, page and form
 * rendering, correctable form errors and fixed internal redirects.
 *
 * Every value that comes from a user (stored records or submitted form data)
 * passes through `escapeHtml` before it reaches the document. Redirects never
 * accept a destination from a request: they take a route name from the fixed
 * route table built by the server.
 */

import { createHash } from "node:crypto";

import { TIMER_BAR_SCRIPT } from "./timer-bar.ts";
import { TIME_EDITOR_SCRIPT } from "./time-editor-script.ts";
import { PASSAGE_BOOKMARK_SCRIPT } from "./passage-bookmark-script.ts";
import type {
  MissingRecordError,
  RecordFamily,
  ValidationError,
  ValidationDiagnostic,
} from "./model.ts";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escape text for HTML text nodes and quoted attribute values. The five
 * characters that can change markup or leave a quoted attribute are replaced;
 * everything else is left as is, so the stored text reads back unchanged.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * One offered action as an outlined secondary anchor in its own paragraph, so a
 * list keeps its own reading order and the action sits with the list's heading
 * rather than inside a row, a count link or a write form. The completed href is
 * escaped as an attribute and the whole label as text. Each page names its own
 * destination and label and calls this one renderer, so the secondary-action
 * markup is declared once in the shared helpers.
 *
 * `structural` is the caller's own decoration decision: a destination that is
 * part of the page's structure passes `true` and the anchor carries `ui-link`
 * beside its action class, while a caller that wants an ordinary action passes
 * `false`. The argument is required, so no render site inherits a class the
 * helper chose for it.
 */
const SECONDARY_ACTION = "action-secondary";

export function secondaryLink(href: string, label: string, structural: boolean): string {
  return link(href, label, structural ? `${SECONDARY_ACTION} ui-link` : SECONDARY_ACTION);
}

/** The same secondary action in its own paragraph, for a list's leading action. */
export function secondaryAction(href: string, label: string, structural: boolean): string {
  return `<p>${secondaryLink(href, label, structural)}</p>`;
}

/**
 * The one plain anchor renderer every page, helper and shell uses. It escapes
 * the destination as an attribute and the label as text, so a stored name or a
 * route id can never bring markup into the page.
 *
 * `fixedClass` is the caller's own decoration decision, not the anchor's
 * position: a record title, a navigation or breadcrumb destination, a sort
 * link or an action passes a class here, and a reference inside an explanatory
 * sentence passes nothing at all. A two-argument call therefore stays exactly
 * the classless, underlined prose link it has always been.
 */
export function link(path: string, label: string, fixedClass = ""): string {
  // The plain entry point escapes its own label, then hands the anchor's
  // construction to the one renderer below.
  return anchor(path, fixedClass, escapeHtml(label));
}

/**
 * One extra attribute a caller wants on an anchor it renders, escaped once
 * here. It is how a page marks an anchor with the action it performs, so a
 * test can name the action rather than the anchor's markup: the name is the
 * caller's own and the value is escaped by this one helper.
 */
export function dataAttr(name: string, value: string): string {
  return ` ${escapeHtml(name)}="${escapeHtml(value)}"`;
}

/**
 * The one anchor constructor: the escaped destination, the caller's class
 * attribute and the closing tag are written here, and nowhere else, so every
 * anchor in the application shares them. The class is the caller's own
 * decision and is escaped here; the content is already-final markup.
 */
function anchor(path: string, fixedClass: string, content: string, extra = ""): string {
  const cls = fixedClass === "" ? "" : ` class="${escapeHtml(fixedClass)}"`;
  return `<a href="${escapeHtml(path)}"${cls}${extra}>${content}</a>`;
}

/**
 * One structural anchor whose content is trusted markup the caller composed,
 * for a link that carries more than a label (a count beside a word, an icon
 * beside a written urgency). The destination and the whole class are escaped by
 * this renderer; the content is the caller's already-escaped markup, exactly as
 * the page bodies are.
 */
export function richLink(path: string, fixedClass: string, content: string, extra = ""): string {
  // The plain renderer above escapes a label and delegates; this variant
  // supplies its own composed markup to the same anchor constructor instead.
  // `extra` is the caller's already-escaped attribute text, built with
  // `dataAttr`, so no render site writes an attribute by hand.
  return anchor(path, fixedClass, content, extra);
}

/**
 * One action anchor. `fixedClass` is the caller's complete class decision — the
 * action variant's class, and `ui-link` when the caller wants the structural
 * treatment — so no render site inherits a class this helper chose. It is the
 * one plain anchor renderer with that fixed class, so the anchor construction —
 * escaping, attribute order and quoted class — is declared once and shared with
 * every other anchor in the application.
 */
export function actionLink(fixedClass: string, href: string, label: string): string {
  return link(href, label, fixedClass);
}

/**
 * The one Edit control a record row renders. `href` is the row's own edit
 * destination; `title` is the optional record name that becomes the control's
 * visually-hidden accessible name. Without a title the row keeps the plain
 * `Edit` label every other caller renders, so the row's action class and the
 * anchor construction are declared once for every list renderer (tasks, work
 * items and meetings) instead of at each render site.
 */
export function rowEdit(href: string, title?: string): string {
  const fixedClass = "action-secondary row-edit ui-link";
  return title === undefined
    ? actionLink(fixedClass, href, "Edit")
    : richLink(href, fixedClass, `Edit<span class="visually-hidden"> ${escapeHtml(title)}</span>`);
}

/**
 * The filled primary Add action: the one principal create control a page
 * offers, an indigo anchor carrying one decorative inline plus beside its
 * escaped label. The caller chooses this role explicitly by calling this
 * helper, so no render site inherits a primary treatment from its position or
 * from words the user stored.
 */
export function primaryAddLink(href: string, label: string, action = ""): string {
  const extra = action === "" ? "" : dataAttr("data-action", action);
  return richLink(
    href,
    "action-primary primary-add ui-link",
    `${icon("plus")}<span>${escapeHtml(label)}</span>`,
    extra,
  );
}

/**
 * The compact secondary `+ Add …` text link: the reference's borderless text
 * action, carrying the same inline plus beside its label, for a page that
 * already offers one filled primary and still needs a second, quieter way to
 * start a record. It is its own role, so it never borrows the outlined
 * `action-secondary` box: no border, no fill, just the accent word and glyph.
 */
export function secondaryAddLink(href: string, label: string): string {
  return richLink(href, "secondary-add ui-link", `${icon("plus")}<span>${escapeHtml(label)}</span>`);
}

/**
 * The separately named pencil edit control: one compact anchor with the
 * reference's pencil glyph alone. The whole accessible name — `Edit <record
 * name>` — is carried in one visually-hidden span beside the glyph, so the row
 * stays as compact as every other one and the record name is always escaped.
 */
export function pencilEditLink(href: string, recordName: string): string {
  return richLink(
    href,
    "pencil-edit ui-link",
    `${icon("edit")}<span class="visually-hidden">Edit ${escapeHtml(recordName)}</span>`,
  );
}

/**
 * One anchor opt-in to the structural link treatment: a record title, a
 * navigation destination or a sort link, all of which read as part of the
 * page's structure rather than as a word inside a sentence. The class, not the
 * anchor's position, decides the decoration — a title inside a row, a card or
 * a list is marked here, and a reference in an explanatory sentence is not,
 * even when both point at the same record. It is `link` with the one fixed
 * class, so the anchor construction is declared once.
 */
export function uiLink(path: string, label: string): string {
  return link(path, label, "ui-link");
}

import { renderLayoutDocument, type LayoutContext } from "./layout.ts";
import { icon } from "./ui-icons.ts";
import { UI_STYLESHEET_PATH } from "./ui-stylesheet.ts";
import { enumLabel } from "./ui-values.ts";

/**
 * A rendered page: the document and the response headers it must carry.
 *
 * `title` and `body` are the structured parts `renderPage` built from. The
 * server response boundary reads them to wrap the page in the shared layout
 * when the page was rendered without explicit context; a page that already
 * carries `layout` is sent as it was rendered. Both are optional so a caller
 * that supplies its own raw `html` is never re-wrapped.
 */
export interface Page {
  readonly html: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly title?: string;
  readonly body?: string;
  readonly layout?: LayoutContext;
}

/**
 * Headers every rendered response carries: HTML with a fixed charset, and a
 * content security policy that forbids scripts, external scripts and framing
 * but permits the document's own stylesheet: the one linked asset is served by
 * this same origin at its content-hashed path, and `'unsafe-inline'` keeps the
 * page-local style additions on the pages that emit them. No caching anywhere:
 * the pages are read-only views of the current store.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
});

/**
 * The closed selection of trusted static scripts a page may opt into by name.
 * A page never supplies script source or a hash of its own: the selection is
 * the only source of both the emitted script tags and the script-src hashes
 * derived from the same exact inline bytes. `timerBar` is the bar's fixed
 * elapsed-time and idle-prompt script; a later fixed editor script joins this
 * closed vocabulary without opening a caller-supplied path.
 */
export type TrustedScriptName = "timerBar" | "timeEditor" | "passageBookmark";

/** The exact bytes of one trusted static script, read only through this switch. */
function trustedScriptSource(name: TrustedScriptName): string {
  switch (name) {
    case "timerBar":
      return TIMER_BAR_SCRIPT;
    case "timeEditor":
      return TIME_EDITOR_SCRIPT;
    case "passageBookmark":
      return PASSAGE_BOOKMARK_SCRIPT;
    default: {
      const unknown: never = name;
      throw new Error(`Unknown trusted script: ${String(unknown)}`);
    }
  }
}

/** The base64 SHA-256 hash of one trusted script's exact inline bytes. */
export function trustedScriptHash(name: TrustedScriptName): string {
  const digest = createHash("sha256").update(Buffer.from(trustedScriptSource(name), "utf8")).digest("base64");
  return `sha256-${digest}`;
}

/** The emitted script tags of one selection, in the order the selection names. */
export function trustedScriptTags(names: readonly TrustedScriptName[]): string {
  return names.map((name) => `<script>${trustedScriptSource(name)}</script>`).join("");
}

/**
 * The page headers for one trusted selection: the ordinary `PAGE_HEADERS` when
 * no script is selected, and otherwise the identical headers with the one
 * `script-src` directive appended for exactly the selected scripts' hashes.
 * Every existing CSP directive and every other response header is preserved, so
 * an ordinary page stays script-free and a timer page authorizes only the
 * static hash-approved bar script.
 */
export function pageHeadersFor(names: readonly TrustedScriptName[] = []): Readonly<Record<string, string>> {
  if (names.length === 0) return PAGE_HEADERS;
  const hashes = names.map((name) => `'${trustedScriptHash(name)}'`).join(" ");
  return Object.freeze({
    ...PAGE_HEADERS,
    "Content-Security-Policy": `${PAGE_HEADERS["Content-Security-Policy"]}; script-src ${hashes}`,
  });
}

/**
 * The trusted scripts one layout context opts into, in the closed order the
 * selection names: the timer bar when a timer context was supplied, and the
 * fixed time-entry editor when the page opted into it. An ordinary page, a
 * timer-only layout and a locked-only layout keep exactly the selection they
 * had before; an editor alone or beside a timer emits and authorizes just the
 * scripts its own layout selected, once each.
 */
export function layoutScripts(context: LayoutContext): readonly TrustedScriptName[] {
  const scripts: TrustedScriptName[] = [];
  if (context.timer !== undefined) scripts.push("timerBar");
  if (context.editor === true) scripts.push("timeEditor");
  if (context.passageBookmark === true) scripts.push("passageBookmark");
  return scripts;
}

/**
 * Render a complete document around a body, escaped title included.
 *
 * With an explicit layout context the document is the shared application
 * shell (skip link, navigation, location header, one main landmark). Without
 * context the page is still a complete, usable document, so existing callers
 * and tests keep working; the server fills in the layout at the response
 * boundary from the accepted route and the authoritative snapshot and keeps
 * the page's own headers, which are always `PAGE_HEADERS`.
 */
export function renderPage(title: string, body: string, layout?: LayoutContext): Page {
  if (layout !== undefined) {
    return {
      html: renderLayoutDocument(layout, title, body),
      headers: pageHeadersFor(layoutScripts(layout)),
      title,
      body,
      layout,
    };
  }
  // The bare document and the contextual shell share one stylesheet: the same
  // token definitions, so a page rendered without context is themed and
  // measured exactly as the shell's pages are. It is the one linked asset, at
  // the same root-relative content-addressed URL the shell uses, so both
  // documents resolve the same sheet and neither carries it inline. The
  // fallback carries the shell's token-based page padding instead of a literal
  // margin.
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<link rel="stylesheet" href="${UI_STYLESHEET_PATH}">`,
    "</head>",
    "<body>",
    `<main id="main" class="bare"><h1>${escapeHtml(title)}</h1>`,
    body,
    "</main>",
    "</body>",
    "</html>",
  ].join("\n");
  return { html, headers: PAGE_HEADERS, title, body };
}

/**
 * One correctable field problem: the field, its message and the submitted value.
 *
 * `message` is the raw refusal the validator produced and stays the identity a
 * caller and a test compare against; `display` is optional wording shown in its
 * place by both the alert and the control's own message — a presentation
 * boundary adds it only for a refusal whose whole reason it has recognised, so
 * every other message keeps the shared wording fallback.
 */
export interface FieldError {
  readonly field: string;
  readonly message: string;
  readonly value?: string;
  readonly display?: string;
}

/**
 * One presentation group of a record form: the legend a group of related
 * controls is shown under, and the control names that belong to it, in the
 * order they are shown.
 *
 * The groups describe the form only. The field array still drives the profile
 * views, so the requested order and grouping are carried as optional metadata
 * beside the fields and never by reordering the field definitions.
 */
export interface FormGroup {
  readonly legend: string;
  readonly fields: readonly string[];
  /**
   * Optional plain-text guidance for the whole group, shown escaped immediately
   * after the legend. It is written directly below the legend because it applies
   * to every alternative the group offers, not to any one control.
   */
  readonly guidance?: string;
}

/**
 * Optional presentation metadata for a record form: the ordered groups its
 * visible controls are shown under and the primary button's wording ("Create
 * client", "Save task"). Both are optional, so a caller that omits them keeps
 * the flat form and `Save` wording it had before.
 */
export interface FormPresentation {
  readonly groups?: readonly FormGroup[];
  readonly submitLabel?: string;
  /**
   * Opt-in client-form presentation metadata: the mode the form is drawn in,
   * the Cancel destination its footer links to, the archive-derived Status
   * indication shown beside the rate and the help sentence belonging to the
   * rate control. Absent for every other family, which keeps the shared grouped
   * form exactly as it was.
   */
  readonly client?: ClientFormPresentation;
  /**
   * Opt-in engagement card presentation metadata: the linked parent client
   * its heading names, the client's own rate (null when unset) the local rate
   * explanation falls back to, and the Cancel destination its footer links to.
   * Absent for every other family; the full edit form supplies it too.
   */
  readonly engagement?: EngagementFormPresentation;
  /**
   * The submit button's variant. A principal create or save submission is
   * `primary` (the default); a correction that is not the page's principal
   * write — a refused board Move — states `secondary`, and `renderForm`
   * honors it, keeping the same POST target and submitted values.
   */
  readonly submitVariant?: "primary" | "secondary";
}

/**
 * The engagement creation form's own presentation metadata, built once per
 * page so the GET and its refused submission share one definition.
 */
export interface EngagementFormPresentation {
  /** The page heading and corrected-form heading: `Add engagement`. */
  readonly heading: string;
  /** The linked parent client's stored identity. */
  readonly clientId: string;
  /** The linked parent client's stored name, shown escaped. */
  readonly clientName: string;
  /** The parent client's dollar rate, or null when it has none. */
  readonly clientRate: number | null;
  /** The Cancel destination: the encoded parent client's detail page, or the
   * encoded engagement detail page on the full edit form. */
  readonly cancelHref: string;
  /**
   * True on the full edit form only, which adds the sentence `Changes to the
   * rate apply only to new entries.` beneath the rate explanation. Add keeps
   * its fresh-form guidance alone.
   */
  readonly historicalNote?: boolean;
}

/**
 * One record family's presentation, defined once: the ordered groups its
 * controls are shown under and the wording of its filled button in each mode.
 * A route asks for the presentation of the mode it renders, so a family's GET
 * and its correction page are drawn from the same definition.
 */
/** The client form's own presentation metadata, built once per mode. */
export interface ClientFormPresentation {
  readonly mode: "create" | "edit";
  /** The Cancel destination: `/clients` on add, the encoded detail on edit. */
  readonly cancelHref: string;
  /** The archive-derived Status word shown in the disabled indication. */
  readonly statusLabel: string;
  /** The rate help sentence shown below the rate and named by its input. */
  readonly help: string;
}

export interface RecordFormDefinition {
  readonly groups: readonly FormGroup[];
  readonly labels: { readonly create: string; readonly save: string };
}

/** The presentation of a record family in one mode: its creation or edit form. */
export function recordPresentation(
  definition: RecordFormDefinition,
  mode: "create" | "save",
): FormPresentation {
  return { groups: definition.groups, submitLabel: definition.labels[mode] };
}

/**
 * A form problem that the user can correct. It carries the submitted values so
 * the form can be shown again with them filled in. `message` is a summary for
 * the whole form; when it is absent the field messages stand alone.
 */
export class FormError extends Error {
  readonly values: Readonly<Record<string, string>>;
  readonly fieldErrors: readonly FieldError[];
  /** The controls the form was rendered with, so it can be shown again as it was. */
  readonly fields: readonly FieldSpec[];
  /** The fixed internal destination the form posted to. */
  readonly action: string;
  /**
   * The presentation a record form was rendered with (its groups and its
   * button wording), so a corrected form looks exactly like the form that was
   * refused. Absent for a form that has no such metadata.
   */
  presentation?: FormPresentation;
  /**
   * An escaped notice shown above the corrected form, such as a record's
   * archive notice. A route sets it only when the record it corrects is
   * effectively archived, so a refused submission on an archived record's
   * edit or create page keeps its page marked and usable. Empty by default.
   */
  notice: string;
  /**
   * The form's encoding, as the form that produced the refusal stated it. A
   * corrected multipart form must be submitted the same way, so a route that
   * opts into `multipart/form-data` sets it here and the corrected form keeps
   * that encoding. Empty by default, which keeps the browser's url-encoded
   * default.
   */
  enctype: string;
  /**
   * The structured refusal this correction came from, when the route knows it.
   * The stored `fieldErrors` and their raw messages are untouched; the display
   * wording for the alert and the inline corrections is derived from this
   * diagnostic when the form is rendered.
   */
  readonly diagnostic?: ValidationDiagnostic;

  constructor(
    message: string,
    values: Readonly<Record<string, string>>,
    fieldErrors: readonly FieldError[] = [],
    fields: readonly FieldSpec[] = [],
    action = "/",
    diagnostic?: ValidationDiagnostic,
  ) {
    super(message);
    this.name = "FormError";
    this.values = { ...values };
    this.fieldErrors = fieldErrors.map((error) => ({ ...error }));
    this.fields = [...fields];
    this.action = action;
    this.notice = "";
    this.enctype = "";
    this.diagnostic = diagnostic;
  }
  /**
   * Attach the escaped notice to show above the corrected form and return the
   * same error, so a route can add it in one expression. The validation message,
   * field messages and values are untouched.
   */
  withNotice(notice: string): this {
    this.notice = notice;
    return this;
  }
  /**
   * Attach the form's encoding to the corrected form and return the same
   * error, so a refused multipart submission is shown as a multipart form.
   */
  withEnctype(enctype: string): this {
    this.enctype = enctype;
    return this;
  }
  /**
   * Attach the presentation the refused form was rendered with, so the
   * correction form keeps its groups, optional suffixes and button wording.
   */
  withPresentation(presentation: FormPresentation): this {
    this.presentation = presentation;
    return this;
  }
}

/**
 * Render a form problem again: the same controls, the submitted values and
 * the field messages, so every error can be corrected in place. The result is
 * a complete page. It is only rendered by the server, after a route reported a
 * `FormError`; every value in it is escaped.
 */
export function renderFormError(
  error: FormError,
  title = "Check the form",
  layout?: LayoutContext,
): Page {
  const heading = error.presentation?.engagement?.heading ?? title;
  // The stored field errors keep their raw messages and any explicit display
  // wording; the diagnostic's instruction is added to rendering copies so a
  // direct caller comparing the originals still sees the same objects.
  const errors = withDiagnosticDisplay(
    error.diagnostic,
    error.fieldErrors,
    error.fields,
    error.presentation !== undefined,
  );
  const body = renderForm({
    action: error.action,
    fields: error.fields,
    values: error.values,
    errors,
    summary: error.message,
    // A record form keeps its own primary wording and grouping; a form without
    // that metadata keeps the `Try again` default it has always had.
    ...(error.presentation === undefined
      ? { submitLabel: "Try again" }
      : { presentation: error.presentation }),
    ...(error.enctype === "" ? {} : { enctype: error.enctype }),
  });
  // A notice a route attached to the refusal is shown above the form; it is
  // already escaped HTML, and it never replaces the form or its messages.
  return renderPage(heading, error.notice === "" ? body : `${error.notice}\n${body}`, layout);
}

/**
 * Presentation metadata for a stored field: whether it is an identity or
 * parent link (shown from the record, never submitted for change) and, for a
 * status, state or enum value, whether it is shown as a text badge.
 *
 * The metadata is deliberately optional. A field without it is an ordinary
 * editable value; a field with `identity` is rendered as read-only text beside
 * the record and never as a control.
 */
export interface FieldPresentation {
  /** True for an id or a parent link: identity and parent fields. */
  readonly identity?: boolean;
  /** True for a value that is useful to show as a text badge. */
  readonly badge?: boolean;
}

/**
 * One typed value read from a stored record for display: its label, the
 * stored text and whether it is shown as a badge. Rendering escapes the text.
 */
export interface DisplayValue {
  readonly label: string;
  readonly value: string;
  readonly badge?: boolean;
}

/** Definition of one form control. */
export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  /** The control kind: a text, textarea, select, date or native file input. */
  readonly type?: "text" | "textarea" | "select" | "date" | "file" | "number";
  /**
   * True for a numeric rate control: the number input carries `min="0"`,
   * `step="0.01"` and a decimal keypad. A value a browser would discard is
   * shown as a text input instead, so a rejected rate stays visible exactly as
   * submitted and resubmits unchanged.
   */
  readonly decimal?: boolean;
  /** Presentation metadata; absent for an ordinary editable value. */
  readonly presentation?: FieldPresentation;
  /** Options for a select control. */
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  /**
   * True when the options are a model enum: each is shown with its common
   * human wording (`In progress` for `in_progress`) while the exact stored
   * token stays the option's value. The label is resolved when the form is
   * rendered, so no module initialisation depends on the label table.
   */
  readonly enumOptions?: boolean;
  /** Value shown when the form is first displayed. */
  readonly value?: string;
  readonly required?: boolean;
  /**
   * True for a genuinely optional text, date or project control. Its label is
   * shown with an `(optional)` suffix; a required control and a fixed-set
   * choice that always takes a value are never marked optional.
   */
  readonly optional?: boolean;
  /**
   * True for a fixed, server-chosen field that must still appear in the
   * submitted values (for example a record id an edit posts back) but is not
   * shown as a control. Its value travels in a hidden input, always escaped.
   */
  readonly hidden?: boolean;
}

/**
 * The problem summary of a form: one alert for the whole form. It names every
 * reported field problem, including one attached to a visible control, and the
 * identity or parent problems that have no control of their own. When the form
 * has no field problems it carries the form's own message.
 */
export function renderFormSummary(
  summary: string,
  errors: readonly FieldError[] = [],
  fields: readonly FieldSpec[] = [],
  presentation?: FormPresentation,
): string {
  const shown = displayMessages(fields, presentation !== undefined);
  const items = errors.map((error) => {
    const field = fields.find((candidate) => candidate.name === error.field && candidate.hidden !== true);
    return `<li>${escapeHtml(error.display ?? shown(error.message, field))}</li>`;
  });
  // The alert lists every reported problem in the user's own words. The form's
  // own message is the alert's sentence only when no listed field error carries
  // that same raw message, so a problem the list already states is never
  // repeated above it as a raw sentence. The test is on the message itself, so
  // it holds for a grouped record form and for a plain one alike; a
  // summary-only problem (an unattributable conflict, a hidden link, an unknown
  // selected value) carries no such listed error and keeps its sentence.
  const represented = errors.some((error) => error.message === summary);
  const sentence = represented ? "" : `<p>${escapeHtml(shown(summary))}</p>`;
  return `<div role="alert">${sentence}${items.length === 0 ? "" : `<ul>${items.join("")}</ul>`}</div>`;
}

/**
 * Translate a refusal message for display with the form's own field labels.
 * A missing value and an unoffered enum choice become plain instructions for
 * every caller, so a board movement's refusal and a record form's alike read
 * the user's own words. The date wording is scoped to record forms (a form
 * rendered with presentation metadata), so a form that is not one keeps the
 * date reason it has always shown.
 */
function displayMessages(
  fields: readonly FieldSpec[],
  recordForm: boolean,
): (message: string, field?: FieldSpec) => string {
  return (message, field) =>
    (field === undefined ? undefined : recordReason(message, field, fields, recordForm)) ??
    displayMessage(message, fields);
}

/**
 * The user's own words for a field's refusal, when the message names exactly
 * that field and states one of the reasons the validator is known to use: a
 * missing value, a date it cannot read, or a value outside the offered set.
 * The instruction is built from the field's base label (its `(optional)`
 * suffix left out), so it reads the same in the alert and beside the control.
 * A message about another control, a quoted value, or any other reason returns
 * undefined and is translated word for word as before.
 */
function recordReason(
  message: string,
  field: FieldSpec,
  fields: readonly FieldSpec[],
  recordForm: boolean,
): string | undefined {
  if (namedVisibleField(message, fields) !== field.name) return undefined;
  // Only the validator's complete messages are recognised: the whole message is
  // `<field> must be <reason>`, with no leading or trailing text. The subject is
  // the record-qualified field path (`task.dueDate`, `work item.title`). A
  // refusal that names another record's field, quotes a value or carries any
  // other reason is not one of these shapes and falls through to the
  // quote-aware label substitution.
  const complete = /^(.*\S) must be (.+)$/u.exec(message);
  if (complete === null || !subjectNamesField(complete[1], field)) return undefined;
  const reason = complete[2];
  if (reason === "nonblank") return `${field.label} is required`;
  if (
    recordForm &&
    field.type === "date" &&
    (reason === "a YYYY-MM-DD date" || reason === "a real calendar date")
  ) {
    return `Enter a valid date for ${lowerLabel(field)}`;
  }
  const choice = /^one of (.+)$/u.exec(reason);
  if (choice !== null && offeredChoice(field, choice[1])) {
    return `Choose a valid ${lowerLabel(field)}`;
  }
  return undefined;
}

/**
 * True when a refusal's subject is exactly the field's own name: a bare control
 * name (`dueDate`) on its own, or the record-qualified path the store writes
 * (`task.dueDate`, `work item.title`), whose leading words are the record's own
 * family words.
 */
function subjectNamesField(subject: string, field: FieldSpec): boolean {
  const words = subject.split(/\s+/u);
  const last = words[words.length - 1] ?? "";
  if (fieldName(last) !== field.name) return false;
  if (!last.includes(".")) return words.length === 1;
  return words.slice(0, -1).every((word) => RECORD_PREFIXES.has(word));
}

/**
 * True when an enum refusal's allowed list is exactly the values the select
 * offers. A message that lists another set (a refusal about a value from
 * another enum, which the validator states with this enum's own values only
 * when the field itself is the select's) is not an instruction about the
 * offered choices, so it falls through to the label substitution.
 */
function offeredChoice(field: FieldSpec, allowed: string): boolean {
  if (field.type !== "select") return false;
  const offered = (field.options ?? []).map((option) => option.value);
  const listed = allowed.split(/, /u);
  if (offered.length === 0 || listed.length !== offered.length) return false;
  return listed.every((value, index) => value === offered[index]);
}

/** A field's base label in lower case, for an instruction such as `due date`. */
function lowerLabel(field: FieldSpec): string {
  return field.label.toLowerCase();
}

/**
 * A refusal message with its field references replaced by the form's own
 * labels. Only the text outside quoted values is read, so a submitted value
 * that contains a field-like word (a parent quoting `projectId`, a title
 * quoting `title`) is preserved exactly. A reference is a qualified field name
 * (`task.dueDate`) or a bare control name (`projectId`); an incidental bare
 * `id` is ordinary text (`No project with id "p"`) and is left alone. Hidden
 * controls are translated too, so their problems keep their place in the
 * summary rather than becoming a visible control's inline message.
 */
function displayMessage(message: string, fields: readonly FieldSpec[]): string {
  const labels = new Map<string, string>();
  for (const field of fields) labels.set(field.name, field.label);
  const parts = splitMessageParts(message);
  const words = parts.filter((part) => part.word).map((part) => part.text);
  const rebuilt: string[] = [];
  let wordIndex = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part.word) {
      rebuilt.push(part.text);
      continue;
    }
    const word = part.text;
    const firstWord = wordIndex === 0;
    const next = words[wordIndex + 1];
    wordIndex += 1;
    // A stored message may name a field through a record path split across
    // words (`work item.state`, `transcript target.create.title`). The
    // record-family word is not part of the label, so it is dropped with its
    // following space.
    if (
      RECORD_PREFIXES.has(word) &&
      next !== undefined &&
      next.includes(".")
    ) {
      if (
        index + 1 < parts.length &&
        !parts[index + 1].word &&
        /^\s+$/.test(parts[index + 1].text)
      ) {
        index += 1;
      }
      continue;
    }
    const leading = /^[^A-Za-z0-9_]*/.exec(word)?.[0] ?? "";
    const trailing = /[^A-Za-z0-9_\]]*$/.exec(word)?.[0] ?? "";
    const core = word.slice(leading.length, word.length - trailing.length);
    const cleaned = core.replace(/[[][0-9]+[]]/g, "");
    if (
      core === "" ||
      cleaned === "" ||
      (!cleaned.includes(".") && cleaned === "id")
    ) {
      rebuilt.push(word);
      continue;
    }
    const name = cleaned.includes(".")
      ? cleaned.slice(cleaned.lastIndexOf(".") + 1)
      : cleaned;
    // A qualified field name is always a reference. A bare control name is a
    // reference only where it introduces the problem: as the message's first
    // word before its reason, immediately before a quoted value, or in the
    // store's known missing-field wording that lists the controls a form needs
    // (`creating a meeting needs a title and a date`). A bare word that merely
    // appears in ordinary prose (the "date" at the end of a date reason,
    // "file" in import guidance) is left exactly as written.
    const reference =
      cleaned.includes(".") ||
      (firstWord && next !== undefined && /^(must|is|has|cannot|should|was|does)\b/.test(next)) ||
      followedByQuotedValue(parts, index) ||
      namedInRequiredList(words, wordIndex - 1, labels) ||
      namedInAlternativeList(words, wordIndex - 1);
    if (!reference) {
      rebuilt.push(word);
      continue;
    }
    const label = labels.get(name);
    rebuilt.push(label === undefined ? word : `${leading}${label}${trailing}`);
  }
  return rebuilt.join("");
}

/**
 * True when a word names one of the controls a refusal's known missing-field
 * wording lists: a list introduced by `needs`, `requires`, `missing` or
 * `without`, whose items may be separated by articles, `and`/`or`, descriptive
 * words and other listed controls (`needs a title and a date`). Only a word
 * that is one of the form's own control names is a reference; ordinary prose
 * after the introducer ends the list.
 */
function namedInRequiredList(
  words: readonly string[],
  index: number,
  labels: ReadonlyMap<string, string>,
): boolean {
  for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
    const name = wordName(words[candidate]);
    if (REQUIRED_LIST_INTRODUCERS.has(name)) return true;
    if (REQUIRED_LIST_FILLERS.has(name)) continue;
    if (labels.has(name)) continue;
    return false;
  }
  return false;
}

/** The bare field name a message word carries, without punctuation or padding. */
function wordName(word: string): string {
  const leading = /^[^A-Za-z0-9_]*/.exec(word)?.[0] ?? "";
  const trailing = /[^A-Za-z0-9_\]]*$/.exec(word)?.[0] ?? "";
  return word
    .slice(leading.length, word.length - trailing.length)
    .replace(/[[][0-9]+[]]/g, "");
}

/**
 * True when a word names one of the controls a refusal's known "exactly one"
 * wording offers as alternatives: the source controls of a transcript import
 * (`Submit exactly one transcript: a nonempty paste or a selected file, never
 * both and never neither`). The wording introduces a choice between controls,
 * so a word after it that is one of the form's own control names is a
 * reference. Ordinary prose outside that wording is left exactly as written.
 */
function namedInAlternativeList(words: readonly string[], index: number): boolean {
  for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
    if (wordName(words[candidate]) !== "exactly") continue;
    return wordName(words[candidate + 1] ?? "") === "one";
  }
  return false;
}

/** Wording that introduces the controls a refusal says the form needs. */
const REQUIRED_LIST_INTRODUCERS: ReadonlySet<string> = new Set([
  "needs",
  "requires",
  "missing",
  "without",
]);

/** Wording that may sit between an introducer and the controls it lists. */
const REQUIRED_LIST_FILLERS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "real",
  "valid",
  "nonblank",
  "nonempty",
  "positive",
]);

/** True when the next non-whitespace text after a word opens a quoted value. */
function followedByQuotedValue(parts: readonly MessagePart[], index: number): boolean {
  for (let candidate = index + 1; candidate < parts.length; candidate += 1) {
    const part = parts[candidate];
    if (part.word) return false;
    if (/^\s*$/.test(part.text)) continue;
    return /^["'`]/.test(part.text);
  }
  return false;
}

/** Record-family words that may precede a dotted field path. */
const RECORD_PREFIXES: ReadonlySet<string> = new Set([
  "client",
  "engagement",
  "item",
  "meeting",
  "project",
  "task",
  "transcript",
  "work",
]);

/** One piece of a refusal message: a word outside quotes, or literal text. */
interface MessagePart {
  readonly text: string;
  readonly word: boolean;
}

/**
 * Split a message into its words outside every complete quoted value and the
 * literal text between them, so quoted values and punctuation are preserved
 * exactly. A quoted value opens at a quote character that begins a word and
 * runs until the next same quote; an escaped quote belongs to the value and
 * does not close it. A quote inside a word (such as an apostrophe) is not a
 * value opener.
 */
function splitMessageParts(message: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let word = "";
  let quote: string | null = null;
  const flush = (): void => {
    if (word === "") return;
    parts.push({ text: word, word: true });
    word = "";
  };
  for (let index = 0; index < message.length; index += 1) {
    const char = message[index];
    if (quote !== null) {
      if (char === "\\" && message[index + 1] === quote) {
        parts.push({ text: char + quote, word: false });
        index += 1;
        continue;
      }
      parts.push({ text: char, word: false });
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      if (word === "") {
        flush();
        quote = char;
        parts.push({ text: char, word: false });
        continue;
      }
      word += char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      parts.push({ text: char, word: false });
      continue;
    }
    word += char;
  }
  flush();
  return parts;
}

/**
 * The visible control a refusal message names, when the message names one.
 *
 * A message names a field only by its actual identity: the qualified form the
 * store uses (`task.title`, `meeting.date`, `engagement.status`) or a bare
 * word that is exactly one of the visible controls' names (`projectId`). A
 * word inside a quoted submitted value, and an incidental word that merely
 * reads like a field name, is not a field reference. A parent link
 * (`engagementId`, `clientId`) and any other hidden control is never matched,
 * so an identity or parent problem stays in the summary alone.
 *
 * The message is read as the text outside every complete quoted value: a
 * quoted value may itself contain spaces, field-like words and even an escaped
 * quote (`\"`), and none of it is ever a field reference. So a parent value
 * that quotes a field name (such as `engagementId "title"`) never marks that
 * visible control. A name outside the quotes may still introduce a quoted
 * value (`projectId: "..."`) and is named as usual.
 *
 * A message that names one of the form's hidden controls (an identity or
 * parent link) in text that the user did not submit is about that link, so it
 * reports no visible control and stays in the summary alone: an unassignable
 * project message (`projectId "p" does not belong to engagementId "e"`)
 * names the hidden engagement link, not the project select. A hidden control is
 * named only by its qualified form (`task.id`): an identity link is never
 * named by a bare message word, because an incidental word such as `id` in
 * `No project with id "p"` is ordinary text, not a field reference. A parent
 * link may still be named bare, as its refusals do (`engagementId "e"`).
 */
export function namedVisibleField(
  message: string,
  fields: readonly FieldSpec[],
): string | undefined {
  const visible = new Set<string>();
  const hidden = new Set<string>();
  for (const field of fields) {
    if (field.hidden === true) hidden.add(field.name);
    else visible.add(field.name);
  }
  const unquotedWords = wordsOutsideQuotes(message);
  // The hidden controls named in the message's own text (never a quoted value).
  // A hidden control whose qualified name is named (`task.id`) is about that
  // control; the message then reports no visible control and stays in the
  // summary alone.
  const namesHidden = unquotedWords.some((word) => {
    const name = hiddenName(word);
    return name !== undefined && hidden.has(name);
  });
  for (const word of unquotedWords) {
    const name = fieldName(word);
    // A hidden control has no visible field of its own, and a message about
    // one stays in the summary alone rather than marking a visible control.
    if (name === "" || hidden.has(name) || namesHidden) continue;
    if (visible.has(name)) return name;
  }
  return undefined;
}

/** The field a message word names, if it names one: a qualified name
 * (`task.title`, `task.dueDate:`) names the part after its record prefix, and
 * a bare word must be a control's exact name. Padded indexes are ignored. */
function fieldName(word: string): string {
  const unquoted = word.replace(/[[][0-9]+[]]/g, "").replace(/[:;,]$/, "");
  if (unquoted === "") return "";
  return unquoted.includes(".") ? unquoted.slice(unquoted.lastIndexOf(".") + 1) : unquoted;
}

/** The hidden control a message word names, if it names one: a qualified name
 * (`task.id`) names it, and so does a bare parent link (`engagementId`), as the
 * parent refusals name it. A bare `id` is not a reference: it is an incidental
 * word of ordinary text (`No project with id "p"`). */
function hiddenName(word: string): string | undefined {
  const cleaned = word.replace(/[[][0-9]+[]]/g, "").replace(/[:;,]$/, "");
  if (cleaned === "") return undefined;
  if (cleaned.includes(".")) return fieldName(cleaned);
  return cleaned === "id" ? undefined : cleaned;
}

/**
 * The text words of a message that lie outside every complete quoted value.
 * A quoted value opens at a quote character that begins a word (`"`, `'` or a
 * backtick) and runs until the next same quote that closes it; an escaped
 * quote (`\"`, `\'`) is part of the value it does not close. An unclosed quote
 * runs to the end of the message, so the rest of the message stays treated as
 * value text rather than as field references. A quote inside a word (such as
 * an apostrophe) is not a value opener.
 */
function wordsOutsideQuotes(message: string): readonly string[] {
  const words: string[] = [];
  let word = "";
  let quote: string | null = null;
  for (let index = 0; index < message.length; index += 1) {
    const char = message[index];
    if (quote !== null) {
      if (char === "\\" && message[index + 1] === quote) {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      // A quote inside a word (such as an apostrophe) is not a value opener.
      if (word === "") quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (word !== "") words.push(word);
      word = "";
      continue;
    }
    word += char;
  }
  if (word !== "") words.push(word);
  return words;
}

/**
 * The field problems a refusal message reports: the visible control it names,
 * with the submitted value the form holds. A message that names no visible
 * control (a hidden identity or parent link, or a record the form cannot
 * name) reports nothing and stays in the summary alone.
 *
 * `selected` names the control a form boundary already knows the refusal is
 * about, by its field identity (the project select), together with the value
 * the submission gave it. It is used only when the message names no visible
 * control of its own and its own text (outside every quoted value) quotes
 * exactly that submitted value as a complete reference (`No project with id
 * "project-99"`). The value is compared as the text the message carries, so
 * the store's JSON-encoded form (`\"`, `\\`, `\n`, `\t`) matches a value
 * that contains a quote, a backslash or a newline. Then the problem is
 * associated with that control, whatever other control happens to hold the
 * same text, so an unknown value the user selected points at the choice that
 * has to be corrected. It never overrides a message that names a visible
 * control, and a message about a hidden identity or parent link (a submitted
 * parent mismatch, an unassignable parent chain) names a different value or a
 * hidden link, so it stays in the summary alone.
 */
export function fieldErrorsFor(
  message: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  selected?: { readonly field: string; readonly value: string },
): readonly FieldError[] {
  const named = namedVisibleField(message, fields);
  if (named !== undefined) return [fieldErrorFor(named, message, values, fields)];
  if (selected === undefined || selected.value === "") return [];
  // A selected control that is not a visible control of this form (a hidden
  // link, or a name the form does not carry) has no control to associate.
  const field = fields.find((candidate) => candidate.name === selected.field && candidate.hidden !== true);
  if (field === undefined) return [];
  if (!quotesSubmittedValue(message, selected.value)) return [];
  return [fieldErrorFor(field.name, message, values, fields)];
}

/**
 * The structured counterpart of `fieldErrorsFor`: the visible control a
 * structured record-field refusal names, by its exact field identity, with the
 * submitted value the form holds. A refusal about an absent, hidden or unknown
 * control reports nothing and stays in the summary alone; a missing-record
 * diagnostic or an untagged refusal reports nothing either.
 */
export function fieldErrorsForDiagnostic(
  diagnostic: ValidationDiagnostic | undefined,
  message: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): readonly FieldError[] {
  if (diagnostic === undefined || diagnostic.kind !== "record_field") return [];
  const field = fields.find(
    (candidate) => candidate.name === diagnostic.field && candidate.hidden !== true,
  );
  if (field === undefined) return [];
  return [fieldErrorFor(field.name, message, values, fields)];
}

/**
 * The structured conversion the task, work-item and meeting record forms share.
 * A record-field refusal of the form's own family is delegated to
 * `fieldErrorsForDiagnostic`, so the control it names is exactly the one the
 * diagnostic identifies. A missing selected project is associated with the
 * visible project select only when the refusal names the project family and its
 * exact decoded id equals the nonempty project id the edit submitted; a blank
 * project link keeps the store's own correction on that same select.
 *
 * A parent-chain conflict, a hidden identity or parent link, an unrelated
 * refusal and an untagged refusal report nothing and stay in the summary alone.
 */
export function recordFormFieldErrors(
  error: ValidationError | MissingRecordError,
  family: RecordFamily,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  submittedProjectId?: string,
): readonly FieldError[] {
  const diagnostic = error.diagnostic;
  if (diagnostic === undefined) return [];
  if (diagnostic.kind === "record_field") {
    if (diagnostic.family !== family) return [];
    return fieldErrorsForDiagnostic(diagnostic, error.message, values, fields);
  }
  if (
    diagnostic.kind === "placement" &&
    diagnostic.reason === "blank_link" &&
    diagnostic.selector === "projectId"
  ) {
    return visibleProjectFieldError(error.message, values, fields);
  }
  if (diagnostic.kind === "missing_record" && diagnostic.family === "project") {
    if (submittedProjectId === undefined || submittedProjectId === "") return [];
    if (diagnostic.id === "" || diagnostic.id !== submittedProjectId) return [];
    return visibleProjectFieldError(error.message, values, fields);
  }
  return [];
}

/** One problem on the visible project select, when the form draws one. */
function visibleProjectFieldError(
  message: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): readonly FieldError[] {
  const field = fields.find(
    (candidate) => candidate.name === "projectId" && candidate.hidden !== true,
  );
  if (field === undefined) return [];
  return [fieldErrorFor(field.name, message, values, fields)];
}

/**
 * The user's own instruction for a structured record-field refusal, derived
 * from the diagnostic and the form's own control: required text names the
 * control's label, an unoffered choice compares the diagnostic's ordered
 * vocabulary with the ordered options the select offers, and a date reason
 * applies only to a date control on a form carrying record presentation
 * metadata. Everything else returns undefined and the shared wording fallback
 * handles the raw message.
 */
function diagnosticReason(
  diagnostic: ValidationDiagnostic | undefined,
  field: FieldSpec,
  recordForm: boolean,
): string | undefined {
  if (diagnostic === undefined || diagnostic.kind !== "record_field") return undefined;
  if (diagnostic.field !== field.name) return undefined;
  switch (diagnostic.reason) {
    case "required":
      return `${field.label} is required`;
    case "invalid_choice": {
      if (field.type !== "select") return undefined;
      const offered = (field.options ?? []).map((option) => option.value);
      if (offered.length === 0 || offered.length !== diagnostic.allowed.length) return undefined;
      if (!diagnostic.allowed.every((value, index) => value === offered[index])) return undefined;
      return `Choose a valid ${lowerLabel(field)}`;
    }
    case "invalid_date":
      if (!recordForm || field.type !== "date") return undefined;
      return `Enter a valid date for ${lowerLabel(field)}`;
    case "invalid_field":
    case "invalid_project_id":
    case "invalid_rate_precision":
    case "negative_rate":
    case "blank_confirmed_description":
    case "multiline_description":
      return undefined;
  }
}

/**
 * Rendering copies of the form's field errors: an error whose control has a
 * structured instruction keeps any explicit `display` it was given, and
 * otherwise takes the diagnostic-derived wording when one applies. The stored
 * errors the caller passed are never modified.
 */
function withDiagnosticDisplay(
  diagnostic: ValidationDiagnostic | undefined,
  errors: readonly FieldError[],
  fields: readonly FieldSpec[],
  recordForm: boolean,
): readonly FieldError[] {
  return errors.map((error) => {
    if (error.display !== undefined) return { ...error };
    const field = fields.find(
      (candidate) => candidate.name === error.field && candidate.hidden !== true,
    );
    if (field === undefined) return { ...error };
    const display = diagnosticReason(diagnostic, field, recordForm);
    if (display !== undefined) return { ...error, display };
    // A tagged unoffered choice whose own vocabulary differs from the options
    // the control offers is not an instruction about those choices: the
    // existing label substitution is used, and the sentence-derived choice
    // prompt is not inferred from wording the diagnostic has contradicted.
    if (
      diagnostic !== undefined &&
      diagnostic.kind === "record_field" &&
      diagnostic.reason === "invalid_choice" &&
      diagnostic.field === field.name
    ) {
      return { ...error, display: displayMessage(error.message, fields) };
    }
    return { ...error };
  });
}

/** One field problem for a visible control, with the value the form holds. */
function fieldErrorFor(
  name: string,
  message: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): FieldError {
  const field = fields.find((candidate) => candidate.name === name && candidate.hidden !== true);
  const value = values[name] ?? field?.value;
  return value === undefined ? { field: name, message } : { field: name, message, value };
}

/**
 * True when a refusal message quotes the submitted value of the selected
 * control as the value it cannot find or match, outside any field reference:
 * the message's own text quotes exactly that value as one complete quoted
 * value (`No project with id "project-99"`) and names no hidden parent link.
 * The quoted text is decoded the way the message wrote it (the store writes
 * it with `JSON.stringify`), so an invalid value holding a double quote, a
 * backslash, a newline or a tab still matches its own serialized message.
 * Then the value the user selected is the problem, so the presentation
 * boundary associates the message with that control. A message about a hidden
 * parent link (a parent chain that needs a submitted parent) names that link
 * and stays in the summary alone.
 */
function quotesSubmittedValue(message: string, value: string): boolean {
  if (quotedReference(message, value) === undefined) return false;
  const parents = new Set(["clientId", "engagementId"]);
  const linked = wordsOutsideQuotes(message).some((word) => {
    const name = hiddenName(word);
    return name !== undefined && parents.has(name);
  });
  return !linked;
}

/** The quoted reference in a message that carries `value`; undefined when no
 * quoted reference carries it. A quoted reference is a complete quoted value
 * that is delimited as a value in the message: it opens at a quote character
 * that begins a word and closes at the matching quote (escaped quotes belong
 * to the value) before a word boundary, so the value appears as a whole
 * (`"project-99"`, `"project-99" is not a project`) and never as a fragment
 * of a longer value (`"project-99x"`). A reference is not required to be the
 * whole quoted value, so a message that qualifies a value (`"project-99" (not
 * a project)`) still carries it. */
function quotedReference(message: string, value: string): string | undefined {
  if (value === "") return undefined;
  const opens = /("|'|`)/g;
  for (let match = opens.exec(message); match !== null; match = opens.exec(message)) {
    // A quote inside a word (such as an apostrophe) opens no value.
    if (match.index > 0 && !/\s/.test(message[match.index - 1])) continue;
    const quote = match[1];
    let raw = "";
    let closed = false;
    let end = message.length;
    for (let index = match.index + match[0].length; index < message.length; index += 1) {
      const char = message[index];
      if (char === "\\" && quote === "\"" && message[index + 1] === "\\") {
        // A JSON double-quoted value escapes a backslash as `\\`, so a value
        // ending in a backslash carries an escaped pair just before the
        // closing quote; the pair belongs to the value, not to its end.
        raw += char + (message[index + 1] ?? "");
        index += 1;
        continue;
      }
      if (char === "\\" && message[index + 1] === quote) {
        raw += char + quote;
        index += 1;
        continue;
      }
      if (char === quote) {
        closed = true;
        end = index;
        break;
      }
      raw += char;
    }
    if (!closed || (end + 1 !== message.length && !/\s/.test(message[end + 1]))) continue;
    if (decodedQuotedText(raw, quote) === value) return raw;
  }
  return undefined;
}

/**
 * The value a quoted reference carries, decoded the way the message's writer
 * encoded it. A message that carries JSON (the store's `JSON.stringify`)
 * quotes its values with a double quote and escapes `\"`, `\\`, `\/`,
 * `\b`, `\f`, `\n`, `\r`, `\t` and `\uXXXX`; other escapes are left as
 * written. A single-quoted or backtick-quoted reference carries its text as
 * written, escaped quotes included.
 */
function decodedQuotedText(raw: string, quote: string): string {
  if (quote !== "\"") return raw;
  let decoded = "";
  let index = 0;
  while (index < raw.length) {
    const char = raw[index];
    if (char !== "\\") {
      decoded += char;
      index += 1;
      continue;
    }
    const next = raw[index + 1];
    const simple = JSON_ESCAPES[next];
    if (simple !== undefined) {
      decoded += simple;
      index += 2;
      continue;
    }
    if (next === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(index + 2, index + 6))) {
      decoded += String.fromCharCode(Number.parseInt(raw.slice(index + 2, index + 6), 16));
      index += 6;
      continue;
    }
    decoded += char + (next ?? "");
    index += next === undefined ? 1 : 2;
  }
  return decoded;
}

/** The JSON escapes a double-quoted reference may carry, decoded. */
const JSON_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
});

/**
 * Render a form that posts to a fixed internal destination. The action is an
 * escaped route, the method is POST, and every control shows the submitted
 * value (or the initial value) escaped. One alert summarises the form's
 * problems. A reported problem for a visible field also marks that control
 * `aria-invalid="true"` and points it at its own message with
 * `aria-describedby`, so the control and its correction are associated. The
 * error for a name that has no visible control (an identity or parent link
 * that is shown from the record, never submitted) stays in the summary alone.
 */
export function renderForm(options: {
  readonly action: string;
  readonly fields: readonly FieldSpec[];
  readonly values?: Readonly<Record<string, string>>;
  readonly errors?: readonly FieldError[];
  readonly summary?: string;
  readonly submitLabel?: string;
  /**
   * The form's encoding attribute. A form that carries a file control states
   * `multipart/form-data` so the browser submits its file without a script;
   * absent, the form keeps the browser's default url-encoded submission.
   */
  readonly enctype?: string;
  /**
   * Optional record-form presentation: the ordered groups its visible controls
   * are shown under, and the primary button's own wording. Absent, the form is
   * the flat, ungrouped form every existing caller renders, and the button
   * keeps the `Save` default or the caller's own `submitLabel`.
   */
  readonly presentation?: FormPresentation;
  /**
   * An optional prefix for every control's id, so several forms can share
   * one page without repeating a control id. Absent, ids keep the plain
   * `field-<name>` shape every existing caller renders.
   */
  readonly idPrefix?: string;
}): string {
  const idPrefix = options.idPrefix ?? "";
  const values = options.values ?? {};
  const errors = options.errors ?? [];
  const presentation = options.presentation;
  const shown = displayMessages(options.fields, presentation !== undefined);
  const parts: string[] = [];
  if (options.summary !== undefined) {
    parts.push(renderFormSummary(options.summary, errors, options.fields, presentation));
  }
  const enctype = options.enctype === undefined ? "" : ` enctype="${escapeHtml(options.enctype)}"`;
  // The refused full engagement edit form is the one record correction that
  // keeps its required Name control without letting native browser validation
  // swallow the submission: the server's own refusal is shown beside each
  // control, and the corrected form must be able to post again (including with
  // an intentionally emptied Name) so that refusal can be read and fixed.
  const engagementCorrection =
    presentation?.engagement !== undefined &&
    options.summary !== undefined &&
    options.fields.some((field) => field.hidden === true && field.name === "id");
  const novalidate = engagementCorrection ? " novalidate" : "";
  // The form element is marked once, so a test reader finds the page's own
  // submission controls natively -- grouped record form or flat correction.
  parts.push(
    `<form method="post" action="${escapeHtml(options.action)}"${enctype}${novalidate} data-form${presentation?.engagement === undefined ? "" : " data-engagement-form"}>`,
  );
  // The hidden identity and parent controls are rendered once, from the fixed
  // field and value data, before any visible control.
  for (const field of options.fields) {
    if (!field.hidden) continue;
    const hiddenValue = values[field.name] ?? field.value ?? "";
    parts.push(
      `<input type="hidden" name="${escapeHtml(field.name)}" value="${escapeHtml(hiddenValue)}">`,
    );
  }
  if (presentation !== undefined && presentation.client !== undefined) {
    parts.push(...renderClientFormParts(options.fields, values, errors, shown, idPrefix, presentation));
  } else if (presentation !== undefined && presentation.engagement !== undefined) {
    parts.push(...renderEngagementFormParts(options.fields, values, errors, shown, idPrefix, presentation));
  } else if (presentation === undefined) {
    for (const field of options.fields) {
      if (field.hidden) continue;
      parts.push(renderControl(field, values, errors, shown, idPrefix));
    }
  } else {
    // Each control is rendered at its first occurrence only. A name that a
    // group repeats, or that a later group names again, is never rendered a
    // second time, so a control id appears exactly once and no form nests in
    // another fieldset.
    const renderedNames = new Set<string>();
    const visible = options.fields.filter((field) => !field.hidden);
    for (const group of presentation.groups ?? []) {
      const controls: string[] = [];
      for (const name of group.fields) {
        if (renderedNames.has(name)) continue;
        const field = visible.find((candidate) => candidate.name === name);
        if (field === undefined) continue;
        renderedNames.add(name);
        controls.push(renderControl(field, values, errors, shown, idPrefix));
      }
      // A group with no available control is left out entirely, so a legend
      // never heads an empty fieldset.
      if (controls.length === 0) continue;
      parts.push(`<fieldset>`);
      parts.push(`<legend>${escapeHtml(group.legend)}</legend>`);
      if (group.guidance !== undefined) {
        parts.push(`<p class="group-guidance" data-group-guidance>${escapeHtml(group.guidance)}</p>`);
      }
      parts.push(controls.join("\n"));
      parts.push(`</fieldset>`);
    }
    // A visible control no group names is still shown once, so no submitted
    // value is ever silently dropped from the form.
    const ungrouped = visible.filter((field) => !renderedNames.has(field.name));
    if (ungrouped.length > 0) {
      parts.push(`<fieldset>`);
      parts.push(`<legend>Other details</legend>`);
      parts.push(ungrouped.map((field) => renderControl(field, values, errors, shown, idPrefix)).join("\n"));
      parts.push(`</fieldset>`);
    }
  }
  const label = presentation?.submitLabel ?? options.submitLabel ?? "Save";
  // A record form's one filled button carries the stylesheet's existing
  // primary class. A form rendered without presentation metadata keeps the
  // plain button it has always had, so its markup is unchanged.
  const primary =
    presentation === undefined
      ? ""
      : ` class="${presentation.submitVariant === "secondary" ? "action-secondary" : "action-primary"}"`;
  const submit = `<button${primary} type="submit">${escapeHtml(label)}</button>`;
  const cancelHref = presentation?.client?.cancelHref ?? presentation?.engagement?.cancelHref;
  if (cancelHref !== undefined) {
    // The client and engagement cards end on their action footer: the outlined
    // Cancel link back to the list, the parent or the record, then the one
    // filled primary submit.
    parts.push(`<div class="form-buttons">${secondaryLink(cancelHref, "Cancel", true)}${submit}</div>`);
  } else {
    parts.push(submit);
  }
  parts.push("</form>");
  return parts.join("\n");
}

/**
 * The client form's one marked card: a building-icon legend heading the single
 * Client details group, the ordered controls in two equal shrinkable columns
 * with the currency inset beside the disabled, unnamed Status indication, the
 * mode-specific rate help and the paired textareas. Every control still comes
 * from the shared control renderer, so labels, escaping, invalid marks and
 * inline corrections are unchanged.
 */
function renderClientFormParts(
  fields: readonly FieldSpec[],
  values: Readonly<Record<string, string>>,
  errors: readonly FieldError[],
  shown: (message: string, field?: FieldSpec) => string,
  idPrefix: string,
  presentation: FormPresentation,
): readonly string[] {
  const client = presentation.client;
  if (client === undefined) return [];
  const visible = fields.filter((field) => !field.hidden);
  const byName = new Map(visible.map((field) => [field.name, field]));
  const helpId = `${idPrefix}field-hourlyRate-help`;
  const wide = new Set(["name", "background"]);
  const cards: string[] = [];
  const rendered = new Set<string>();
  for (const group of presentation.groups ?? []) {
    const body: string[] = [];
    for (const name of group.fields) {
      if (rendered.has(name)) continue;
      const field = byName.get(name);
      if (field === undefined) continue;
      rendered.add(name);
      const cell = wide.has(name) ? `<div class="wide">` : `<div>`;
      if (name === "hourlyRate") {
        body.push(
          `${cell}${renderControl(field, values, errors, shown, idPrefix, {
            currency: true,
            optionalSpan: true,
            describedBy: [helpId],
          })}</div>`,
        );
        body.push(
          `<div><label for="${escapeHtml(`${idPrefix}field-status`)}">Status</label>` +
            `<select id="${escapeHtml(`${idPrefix}field-status`)}" disabled>` +
            ["Active", "Archived"]
              .map(
                (word) =>
                  `<option${word === client.statusLabel ? " selected" : ""}>${escapeHtml(word)}</option>`,
              )
              .join("") +
            `</select></div>`,
        );
        body.push(`<p id="${escapeHtml(helpId)}" class="rate-help wide" data-client-rate-help>${escapeHtml(client.help)}</p>`);
      } else {
        body.push(`${cell}${renderControl(field, values, errors, shown, idPrefix, { optionalSpan: true })}</div>`);
      }
    }
    if (body.length === 0) continue;
    cards.push(`<fieldset data-client-group>`);
    cards.push(`<legend data-client-legend><span class="head-icon">${icon("clients")}</span><span>${escapeHtml(group.legend)}</span></legend>`);
    cards.push(`<div class="client-fields" data-client-fields>${body.join("\n")}</div>`);
    cards.push(`</fieldset>`);
  }
  const ungrouped = visible.filter((field) => !rendered.has(field.name));
  if (ungrouped.length > 0) {
    cards.push(`<fieldset><legend>Other details</legend>`);
    cards.push(ungrouped.map((field) => renderControl(field, values, errors, shown, idPrefix)).join("\n"));
    cards.push(`</fieldset>`);
  }
  return cards;
}

/** The id the engagement rate explanation carries, per id prefix. */
export function engagementRateHelpId(idPrefix: string): string {
  return `${idPrefix}field-hourlyRate-help`;
}

/** The decorative chain glyph the engagement rate explanation opens with. */
const CHAIN_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path d="M9 15l6-6m-7.5 3-2 2a4 4 0 0 0 5.7 5.7l3.3-3.3a4 4 0 0 0 0-5.7M16.5 12l2-2a4 4 0 0 0-5.7-5.7L9.5 7.6a4 4 0 0 0 0 5.7"></path>' +
  "</svg>";

/**
 * The engagement form's one reusable rate explanation. It states, in two spans
 * a stylesheet picks between by the rate input's own placeholder state, what an
 * empty field and a filled field mean; the fallback is presentation only and
 * never a submitted value. With a client rate it names the linked client rate
 * in dollars; without one it states that the engagement stays unpriced and
 * links the parent's Profile destination. Every stored value is escaped once
 * and the link is the shared anchor renderer.
 */
export function engagementRateExplanation(engagement: EngagementFormPresentation, id: string): string {
  const profileHref = `/clients/${encodeURIComponent(engagement.clientId)}#profile`;
  const rate = engagement.clientRate;
  let own: string;
  let inherited: string;
  let tail = "";
  if (rate === null) {
    own = "This engagement uses its own rate. Clear the field to leave the engagement unpriced.";
    inherited = "Leave blank to leave the engagement unpriced.";
    tail = ` Set a rate in ${link(profileHref, "Profile")}.`;
  } else {
    const amount = `<strong>$${rate.toFixed(2)}</strong>`;
    const clientRate = link(profileHref, "client rate");
    own = `This engagement uses its own rate. Clear the field to use the ${clientRate} of ${amount} per hour.`;
    inherited = `Leave blank to use the ${clientRate} of ${amount} per hour.`;
  }
  return [
    `<div class="inherit-note" id="${escapeHtml(id)}" data-engagement-rate-help>`,
    CHAIN_GLYPH,
    `<p><span class="using-own">${own}</span><span class="using-client">${inherited}</span> Enter 0 for $0.00.${tail}</p>`,
    `</div>`,
  ].join("");
}

/**
 * The engagement rate control the full engagement cards and the inline Details
 * terms form share: the shared control renderer with its decorative dollar
 * inset, its muted optional suffix, the presentation-local label `Hourly rate
 * ($)`, the single-space placeholder that lets the stylesheet switch the local
 * explanation on the field's own placeholder state, and the association with
 * `engagementRateHelpId(idPrefix)` the explanation carries. Invalid marks and
 * inline corrections are the shared renderer's, so a refused full-form edit
 * keeps every association it had.
 */
export function renderEngagementRateField(
  field: FieldSpec,
  values: Readonly<Record<string, string>>,
  errors: readonly FieldError[] = [],
  idPrefix = "",
  shown: (message: string, field?: FieldSpec) => string = displayMessages([field], true),
): string {
  const helpId = engagementRateHelpId(idPrefix);
  return renderControl(field, values, errors, shown, idPrefix, {
    currency: true,
    optionalSpan: true,
    label: "Hourly rate ($)",
    placeholder: " ",
    describedBy: [helpId],
  });
}

/**
 * The engagement creation form's one marked card: the layers-icon Engagement
 * details legend, the linked parent client, the ordered controls in two equal
 * shrinkable columns with full-width Name, Objectives and Status, the empty
 * optional dollar rate beside Rounding rule and the local rate explanation
 * beneath them. Every control still comes from the shared control renderer, so
 * labels, escaping, invalid marks and inline corrections are unchanged, and the
 * explanation stays outside every submitted control.
 */
function renderEngagementFormParts(
  fields: readonly FieldSpec[],
  values: Readonly<Record<string, string>>,
  errors: readonly FieldError[],
  shown: (message: string, field?: FieldSpec) => string,
  idPrefix: string,
  presentation: FormPresentation,
): readonly string[] {
  const engagement = presentation.engagement;
  if (engagement === undefined) return [];
  const visible = fields.filter((field) => !field.hidden);
  const byName = new Map(visible.map((field) => [field.name, field]));
  const helpId = engagementRateHelpId(idPrefix);
  const wide = new Set(["name", "objectives", "status"]);
  const cards: string[] = [];
  const rendered = new Set<string>();
  for (const group of presentation.groups ?? []) {
    const body: string[] = [];
    for (const name of group.fields) {
      if (rendered.has(name)) continue;
      const field = byName.get(name);
      if (field === undefined) continue;
      rendered.add(name);
      const cell = wide.has(name) ? `<div class="wide">` : `<div>`;
      if (name === "hourlyRate") {
        body.push(`${cell}${renderEngagementRateField(field, values, errors, idPrefix, shown)}</div>`);
      } else {
        body.push(`${cell}${renderControl(field, values, errors, shown, idPrefix, { optionalSpan: true })}</div>`);
      }
    }
    if (body.length === 0) continue;
    cards.push(`<fieldset data-engagement-group>`);
    cards.push(
      `<legend data-engagement-legend><span class="head-icon">${icon("items")}</span><span>${escapeHtml(group.legend)}</span></legend>`,
    );
    cards.push(`<div class="engagement-body" data-engagement-body>`);
    cards.push(
      `<div class="context-client" data-client-context><span>Client</span>${link(
        `/clients/${encodeURIComponent(engagement.clientId)}`,
        engagement.clientName,
      )}</div>`,
    );
    cards.push(`<div class="engagement-fields" data-engagement-fields>${body.join("\n")}</div>`);
    cards.push(engagementRateExplanation(engagement, helpId));
    if (engagement.historicalNote === true) {
      cards.push(`<p class="tw-sub" data-engagement-rate-note>Changes to the rate apply only to new entries.</p>`);
    }
    cards.push(`</div>`);
    cards.push(`</fieldset>`);
  }
  const ungrouped = visible.filter((field) => !rendered.has(field.name));
  if (ungrouped.length > 0) {
    cards.push(`<fieldset><legend>Other details</legend>`);
    cards.push(ungrouped.map((field) => renderControl(field, values, errors, shown, idPrefix)).join("\n"));
    cards.push(`</fieldset>`);
  }
  return cards;
}

/**
 * Render one visible field's whole labelled control outside a `<form>` builder:
 * the shared label-for, the escaped control and its optional error slot, with
 * an optional id prefix so a page carrying several forms keeps every id
 * distinct. It is the one renderer every hand-composed form shares with
 * `renderForm`, so a rate control reads and validates the same everywhere.
 */
export function renderField(
  field: FieldSpec,
  values: Readonly<Record<string, string>> = {},
  idPrefix = "",
): string {
  const shown = displayMessages([field], true);
  return renderControl(field, values, [], shown, idPrefix);
}

/**
 * Render one visible control: its label above the control, the control itself
 * marked invalid and linked to its own message when the form reports a problem
 * for it, and every attributable message immediately below it. A field with
 * several reported problems keeps every message and every id distinct, and the
 * control's `aria-describedby` names them all.
 */
/** The optional presentation extras a client control carries. */
interface ControlExtras {
  /** True for the rate input: the decorative dollar prefix sits outside it. */
  readonly currency?: boolean;
  /** True to mark the optional suffix as its own muted span. */
  readonly optionalSpan?: boolean;
  /** Extra ids the control is described by, after any of its own messages. */
  readonly describedBy?: readonly string[];
  /** A presentation-local label that replaces the field's shared wording. */
  readonly label?: string;
  /** A placeholder attribute, when a control opts into one. */
  readonly placeholder?: string;
}

function renderControl(
  field: FieldSpec,
  values: Readonly<Record<string, string>>,
  errors: readonly FieldError[],
  shown: (message: string, field?: FieldSpec) => string,
  idPrefix = "",
  extras: ControlExtras = {},
): string {
  const parts: string[] = [];
  const value = values[field.name] ?? field.value ?? "";
  // The id and its error ids are built from the raw field name; each one is
  // escaped exactly once, where it is emitted into an attribute.
  const id = `${idPrefix}field-${field.name}`;
  const fieldErrors = errors.filter((candidate) => candidate.field === field.name);
  const errorIds = fieldErrors.map((_, index) => (index === 0 ? `${id}-error` : `${id}-error-${index + 1}`));
  const tokens = [...errorIds, ...(extras.describedBy ?? [])];
  const described = tokens.map((token) => escapeHtml(token)).join(" ");
  const invalidFlags = errorIds.length === 0 ? "" : ` aria-invalid="true"`;
  const invalid = described === "" ? invalidFlags : `${invalidFlags} aria-describedby="${described}"`;
  const escapedId = escapeHtml(id);
  const required = field.required ? " required" : "";
  const baseLabel = extras.label ?? field.label;
  const label = field.optional === true ? `${baseLabel} (optional)` : baseLabel;
  const shownLabel =
    extras.optionalSpan === true && field.optional === true
      ? `${escapeHtml(baseLabel)} <span class="te-optional">(optional)</span>`
      : escapeHtml(label);
  parts.push(`<div>`);
  parts.push(`<label for="${escapedId}">${shownLabel}</label>`);
  if (extras.currency === true) {
    // The dollar prefix is decorative and sits outside the submitted input, so
    // the value the store sees is the typed amount alone.
    parts.push(`<div class="rate-field"><span aria-hidden="true">$</span>`);
  }
  if (field.type === "textarea") {
    // The HTML parser discards one line feed immediately after the opening
    // tag, so a value starting with CR or LF needs an extra literal LF for
    // the user's first line break to survive a re-render.
    const leadingLineFeed = value.startsWith("\r") || value.startsWith("\n") ? "\n" : "";
    parts.push(
      `<textarea id="${escapedId}" name="${escapeHtml(field.name)}"${required}${invalid}>${leadingLineFeed}${escapeHtml(value)}</textarea>`,
    );
  } else if (field.type === "select") {
    const options = field.options ?? [];
    const choices = options.map((option) => {
      const selected = option.value === value ? " selected" : "";
      // A model enum option keeps its exact stored token as the value and is
      // shown with its common human wording; every other option keeps the
      // label it was given (a project name, a blank choice).
      const label = field.enumOptions === true ? enumLabel(option.value) : option.label;
      return `<option value="${escapeHtml(option.value)}"${selected}>${escapeHtml(label)}</option>`;
    });
    // A re-rendered form shows exactly what was submitted. A value that is
    // not one of the known choices (an explicitly empty one included) is kept
    // as a visible, selected, marked option rather than silently showing a
    // different choice, so the user can see the rejected value and correct it.
    if (!options.some((option) => option.value === value)) {
      choices.push(
        `<option value="${escapeHtml(value)}" selected>${escapeHtml(value === "" ? "(not a valid choice)" : value + " (not a valid choice)")}</option>`,
      );
    }
    parts.push(
      `<select id="${escapedId}" name="${escapeHtml(field.name)}"${required}${invalid}>${choices.join("")}</select>`,
    );
  } else if (field.type === "file") {
    // A file control carries no value: the browser sends the selected file as
    // its own multipart part, and an unchanged one shows nothing. A rejected
    // file is named beside the control, escaped, so the user knows which file
    // was refused; the file itself is never re-submitted by the browser.
    parts.push(
      `<input type="file" id="${escapedId}" name="${escapeHtml(field.name)}"${required}${invalid}>`,
    );
    if (value !== "") {
      parts.push(`<p>Submitted file: ${escapeHtml(value)}</p>`);
    }
  } else if (field.type === "number") {
    // A decimal rate is always a text input with a decimal keypad, so a browser
    // never sanitises a rejected token to empty: the exact submitted value stays
    // visible and resubmits for the existing server-side validation to correct,
    // and an empty submission stays empty as an intentional clear.
    const decimal = field.decimal === true;
    const attrs = decimal ? ' inputmode="decimal"' : "";
    const placeholder =
      extras.placeholder === undefined ? "" : ` placeholder="${escapeHtml(extras.placeholder)}"`;
    parts.push(
      `<input type="${decimal ? "text" : "number"}" id="${escapedId}" name="${escapeHtml(field.name)}" value="${escapeHtml(value)}"${attrs}${placeholder}${required}${invalid}>`,
    );
  } else {
    parts.push(
      `<input type="${inputType(field, value)}" id="${escapedId}" name="${escapeHtml(field.name)}" value="${escapeHtml(value)}"${required}${invalid}>`,
    );
  }
  if (extras.currency === true) parts.push(`</div>`);
  // Every inline correction of this control sits inside one container marked
  // with the field it corrects, and the paragraph inside it keeps the markup it
  // has always had. A reader finds the corrections the page shows beside a
  // control through that mark rather than through any link from the control or
  // any guess about where the paragraph sits, and every form emits its
  // corrections here: a grouped record form, a flat correction and a board
  // movement alike.
  if (fieldErrors.length > 0) {
    parts.push(`<div data-field-errors="${escapeHtml(field.name)}">`);
  }
  for (let index = 0; index < fieldErrors.length; index += 1) {
    parts.push(`<p id="${escapeHtml(errorIds[index])}">${escapeHtml(fieldErrors[index].display ?? shown(fieldErrors[index].message, field))}</p>`);
  }
  if (fieldErrors.length > 0) {
    parts.push(`</div>`);
  }
  parts.push(`</div>`);
  return parts.join("\n");
}

/**
 * The input type a control is rendered with. A rejected date is shown as plain
 * text, so a browser never sanitises it to empty: the exact submitted text stays
 * visible and a resubmission carries it back for correction. An empty value
 * keeps the date control, and so does a real calendar date, which a browser
 * keeps exactly as written.
 */
function inputType(field: FieldSpec, value: string): string {
  if (field.type !== "date") return field.type ?? "text";
  // A date control is used only for an empty value or a date that a browser
  // keeps exactly as written: a well-formed `YYYY-MM-DD` day that is also a
  // real calendar date. Any other submitted text uses a text control, so a
  // rejected value such as `2026-02-30`, `2026-13-01` or `not a date` stays
  // visible in its exact form and resubmits unchanged.
  return value === "" || isCalendarDate(value) ? "date" : "text";
}

/** True for a well-formed `YYYY-MM-DD` value naming a real calendar day. */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Year zero is not a valid year for an HTML date control, which sanitises
  // `0000-MM-DD` to empty; such a value is shown as text so it is kept.
  if (year < 1) return false;
  if (month < 1 || month > 12) return false;
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 && leap ? 29 : daysInMonth;
  return day >= 1 && day <= limit;
}

/** A fixed internal redirect: a status and a destination chosen by the server. */
export interface Redirect {
  readonly location: string;
  readonly headers: Readonly<Record<string, string>>;
}

const REDIRECT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cache-Control": "no-store",
});

/**
 * The fixed route families a redirect may target: the server's own route
 * paths, never a destination taken from a request. The hierarchy detail routes
 * carry a record id in their path, which is always a server-chosen id of a
 * record that exists in the store, escaped through `redirect`, and matched
 * against these exact segment shapes.
 */
const INTERNAL_REDIRECT_PATHS: readonly string[] = Object.freeze([
  "/",
  "/health",
  "/kanban",
  "/tasks",
  "/items",
  // The time pages and the guarded time form destinations: every time write
  // redirects to one of these fixed paths, and a successful invoice review
  // returns to the invoice memo page.
  "/time",
  "/new/time-entry",
  "/time/invoice-memo",
]);
const INTERNAL_REDIRECT_PATTERNS: readonly RegExp[] = Object.freeze([
  /^\/clients\/[A-Za-z0-9_-]+$/,
  /^\/engagements\/[A-Za-z0-9_-]+$/,
  /^\/projects\/[A-Za-z0-9_-]+$/,
  /^\/tasks\/[A-Za-z0-9_-]+$/,
  /^\/items\/[A-Za-z0-9_-]+$/,
  /^\/meetings\/[A-Za-z0-9_-]+$/,
  // The board scopes: the whole board (fixed, above) and one record's board.
  // A board movement redirects only to these server-built validated scopes.
  /^\/clients\/[A-Za-z0-9_-]+\/kanban$/,
  /^\/engagements\/[A-Za-z0-9_-]+\/kanban$/,
  /^\/projects\/[A-Za-z0-9_-]+\/kanban$/,
]);

/**
 * True for one canonical time-entry detail path `/time/time-N`. The suffix
 * follows the store's own id convention: a positive safe integer without a
 * leading zero, so zero, a leading zero and an unsafe large suffix are all
 * refused, and no other time path shape is ever accepted by this check.
 */
function isTimeEntryDetailPath(pathname: string): boolean {
  const match = /^\/time\/time-([1-9][0-9]*)$/.exec(pathname);
  return match !== null && Number.isSafeInteger(Number(match[1]));
}

function isInternalPath(pathname: string): boolean {
  return (
    INTERNAL_REDIRECT_PATHS.includes(pathname) ||
    isTimeEntryDetailPath(pathname) ||
    INTERNAL_REDIRECT_PATTERNS.some((pattern) => pattern.test(pathname))
  );
}

/**
 * The code-unit hex spelling of one stored id, as `passageAnchorId` writes it:
 * every UTF-16 code unit as four lowercase hexadecimal digits. It is kept
 * private here so a redirect destination can check that the passage fragment
 * names the very source its own path segment decodes to.
 */
function redirectUnitHex(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    out += value.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return out;
}

/**
 * The decoded string of one canonical passage reader record segment: the fixed
 * `~` prefix, base64url of a nonempty run of four-digit lowercase hexadecimal
 * code units, in the one spelling the segment codec emits. Anything else,
 * including a padded, non-canonical or percent-escaped spelling, names no
 * record.
 */
function decodeRedirectRecordSegment(segment: string): string | null {
  if (!segment.startsWith("~")) return null;
  const body = segment.slice(1);
  if (body === "" || !/^[A-Za-z0-9_-]+$/.test(body)) return null;
  const hex = Buffer.from(body, "base64url").toString("utf8");
  if (hex === "" || hex.length % 4 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  if (Buffer.from(hex, "utf8").toString("base64url") !== body) return null;
  let value = "";
  for (let index = 0; index < hex.length; index += 4) {
    value += String.fromCharCode(Number.parseInt(hex.slice(index, index + 4), 16));
  }
  return value;
}

/**
 * True when the raw destination is one complete canonical passage bookmark the
 * reader itself builds: exactly three canonical record segments under the fixed
 * meetings/transcripts/sources path, an optional canonical safe decimal page
 * greater than one (page one is the base URL), no query string, and a required
 * source-qualified passage fragment with an optional positive safe hexadecimal
 * continuation offset in canonical spelling. The raw destination is compared
 * with the parsed path and fragment, so no normalization, traversal or escaped
 * spelling can reach a different destination.
 */
function isCanonicalPassageBookmark(rawPath: string, rawFragment: string, target: URL): boolean {
  if (rawFragment === "" || rawPath.includes("?") || target.search !== "") return false;
  if (target.pathname !== rawPath || `#${rawFragment}` !== target.hash) return false;
  const path = /^\/meetings\/([^/]+)\/transcripts\/([^/]+)\/sources\/([^/]+)\/passages(?:\/page\/([1-9][0-9]*))?$/.exec(
    rawPath,
  );
  if (path === null) return false;
  const meetingId = decodeRedirectRecordSegment(path[1]);
  const transcriptId = decodeRedirectRecordSegment(path[2]);
  const sourceId = decodeRedirectRecordSegment(path[3]);
  if (meetingId === null || transcriptId === null || sourceId === null) return false;
  const rawPage = path[4];
  if (rawPage !== undefined) {
    const page = Number(rawPage);
    if (!Number.isSafeInteger(page) || page <= 1 || String(page) !== rawPage) return false;
  }
  const anchor = /^passage-((?:[0-9a-f]{4})+)-((?:[0-9a-f]{4})+)(?:--([1-9a-f][0-9a-f]*))?$/.exec(rawFragment);
  if (anchor === null) return false;
  if (anchor[1] !== redirectUnitHex(sourceId)) return false;
  const offsetHex = anchor[3];
  if (offsetHex !== undefined) {
    const offset = Number.parseInt(offsetHex, 16);
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset.toString(16) !== offsetHex) return false;
  }
  return true;
}

/**
 * Build a redirect to a server-chosen destination. The destination must be an
 * internal absolute path that names one of this server's own fixed routes;
 * anything else is refused, so a redirect can never send a browser off the
 * canonical origin or to an unregistered destination.
 *
 * The destination is validated against the form browsers actually navigate to:
 * whitespace and control characters are rejected outright, a backslash is
 * normalised by browsers into a slash, a leading `//` names an authority, and a
 * URL parser confirms the resolved target stays on the fixed base with no
 * authority, credentials or host. The path (including any query string) must
 * then be one of the routes in `INTERNAL_REDIRECT_PATHS`.
 */
export function redirect(location: string): Redirect {
  // Whitespace and control characters are rejected outright: a browser strips
  // some of them and then reads the rest as a different destination.
  if (/[\s\u0000-\u001f\u007f]/.test(location)) {
    throw new Error("Redirect destinations must be internal routes");
  }
  // Backslashes are treated as separators by browsers, so `/\evil` and
  // `/\\evil` both become `//evil`. Refuse them as well as a leading `//`.
  if (!location.startsWith("/") || location.startsWith("//") || location.includes("\\")) {
    throw new Error("Redirect destinations must be internal routes");
  }
  // Resolve against a fixed base and require that it stays on that base.
  const base = "http://internal.invalid";
  const target = new URL(location, base);
  if (
    target.origin !== base ||
    target.username !== "" ||
    target.password !== "" ||
    target.host !== "internal.invalid"
  ) {
    throw new Error("Redirect destinations must be internal routes");
  }
  // Only the server's own fixed route paths are valid destinations, or one
  // complete canonical passage reader bookmark the reader itself builds.
  const hashAt = location.indexOf("#");
  if (
    hashAt >= 0 &&
    isCanonicalPassageBookmark(location.slice(0, hashAt), location.slice(hashAt + 1), target)
  ) {
    return {
      location,
      headers: { ...REDIRECT_HEADERS, Location: location },
    };
  }
  if (!isInternalPath(target.pathname)) {
    throw new Error("Redirect destinations must be internal routes");
  }
  return {
    location,
    headers: { ...REDIRECT_HEADERS, Location: location },
  };
}
