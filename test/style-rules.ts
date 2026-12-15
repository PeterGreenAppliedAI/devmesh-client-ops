/**
 * The served stylesheet read the way a browser reads it: every rule in source
 * order, each kept only where its media query applies at the width and theme
 * under test, its selectors matched against an element built from the rendered
 * markup, and the winning declaration picked by specificity and source order.
 * `var()` is resolved through the emitted token map, so a test compares the
 * values a reader actually gets rather than the tokens a rule names.
 *
 * The cascade below is the one `grouped-form-style.test.ts` uses; it lives here
 * so a second test reads the same sheet by the same rules instead of pinning a
 * selector's text.
 */
import assert from "node:assert/strict";
import { attrOf, type PageElement } from "./page-reader.ts";

/** One rule of a sheet: its selector alternatives, its body, its queries. */
export interface StyleRule {
  readonly selectors: readonly string[];
  readonly body: string;
  readonly media: string | null;
  readonly order: number;
}

/** Split a stylesheet into its rules, recording each one's media context. */
export function parseRules(style: string): StyleRule[] {
  const rules: StyleRule[] = [];
  const stack: (string | null)[] = [null];
  let order = 0;
  let index = 0;
  while (index < style.length) {
    if (style[index] === "@") {
      const brace = style.indexOf("{", index);
      stack.push(style.slice(index, brace).trim());
      index = brace + 1;
      continue;
    }
    if (style[index] === "}") {
      stack.pop();
      index += 1;
      continue;
    }
    const brace = style.indexOf("{", index);
    const end = style.indexOf("}", brace);
    if (brace < 0 || end < 0) break;
    const body = style.slice(brace + 1, end);
    rules.push({
      selectors: splitSelectorList(style.slice(index, brace)),
      body,
      media: stack[stack.length - 1] ?? null,
      order: (order += 1),
    });
    index = end + 1;
  }
  return rules;
}

/**
 * The alternatives of one selector list, split on its top-level commas only:
 * a comma inside a functional pseudo-class, as `:is(.a,.b)` carries, stays
 * inside that one alternative.
 */
function splitSelectorList(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of text) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

/** One element of a rendered document, with the ancestors a selector reads. */
export interface StyleElement {
  readonly tag: string;
  readonly classes: readonly string[];
  readonly attrs: Readonly<Record<string, string>>;
  readonly states: readonly string[];
  /** True when the element is its parent's first child of its own tag. */
  readonly first?: boolean;
  readonly parent?: StyleElement;
}

/** Build one element of the frame a selector is matched against. */
export function styleElement(
  tag: string,
  options: {
    readonly classes?: readonly string[];
    readonly attrs?: Readonly<Record<string, string>>;
    readonly states?: readonly string[];
    readonly first?: boolean;
    readonly parent?: StyleElement;
  } = {},
): StyleElement {
  return {
    tag,
    classes: options.classes ?? [],
    attrs: options.attrs ?? {},
    states: options.states ?? [],
    first: options.first ?? false,
    parent: options.parent,
  };
}

/** The page shell around one body element: main, the content column and body. */
export function styleShell(parent: StyleElement = styleElement("body")): StyleElement {
  return styleElement("main", {
    attrs: { id: "main" },
    parent: styleElement("div", { classes: ["content"], parent: styleElement("div", { classes: ["layout"], parent }) }),
  });
}

/** True when one media query applies at the width and theme under test. */
export function mediaApplies(query: string | null, width: number, theme: "light" | "dark"): boolean {
  if (query === null) return true;
  for (const condition of query.matchAll(/\(([^)]*)\)/g)) {
    const text = condition[1].replace(/\s+/g, "");
    const range = /^(min|max)-width:(\d+)px$/.exec(text);
    if (range !== null) {
      const value = Number(range[2]);
      if (range[1] === "min" && width < value) return false;
      if (range[1] === "max" && width > value) return false;
      continue;
    }
    if (text === "prefers-color-scheme:dark") {
      if (theme !== "dark") return false;
      continue;
    }
    // An unknown query is not assumed to apply.
    return false;
  }
  return true;
}

/** Split a selector into its compound parts and the combinators between them. */
function selectorParts(selector: string): { compounds: string[]; combinators: string[] } {
  const compounds: string[] = [];
  const combinators: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of selector) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth === 0 && (char === ">" || char === " ")) {
      if (current.trim().length > 0) {
        compounds.push(current.trim());
        if (char === ">") combinators.push(">");
      } else if (char === ">" && compounds.length > 0) {
        combinators[combinators.length - 1] = ">";
      }
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) compounds.push(current.trim());
  while (combinators.length < compounds.length - 1) combinators.push(" ");
  return { compounds, combinators };
}

/** The argument selectors of a functional pseudo-class such as `:not()`. */
function pseudoArguments(token: string): string[] {
  const inner = token.slice(token.indexOf("(") + 1, token.lastIndexOf(")"));
  return inner.split(",").map((part) => part.trim());
}

interface Match {
  readonly a: number;
  readonly b: number;
}

/**
 * Specificity of one compound selector, computed whether or not the element it
 * describes matches: `:not()` and `:is()` take their most specific argument's
 * weight and `:where()` adds none.
 */
function specificityOfCompound(compound: string): Match {
  let a = 0;
  let b = 0;
  const tokens = compound.match(/\*|[.#]?[\w-]+|\[[^\]]*\]|::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?/g) ?? [];
  for (const token of tokens) {
    if (token === "*") continue;
    if (token.startsWith(".") || token.startsWith("[")) {
      a += 1;
      continue;
    }
    if (token.startsWith("::")) {
      b += 1;
      continue;
    }
    if (token.startsWith(":")) {
      const name = /^:([\w-]+)/.exec(token)?.[1] ?? "";
      if (name === "where") continue;
      if (name === "is" || name === "not") {
        let best: Match = { a: 0, b: 0 };
        for (const branch of pseudoArguments(token)) {
          const argument = specificityOfCompound(branch);
          if (argument.a > best.a || (argument.a === best.a && argument.b > best.b)) best = argument;
        }
        a += best.a;
        b += best.b;
        continue;
      }
      a += 1;
      continue;
    }
    b += 1;
  }
  return { a, b };
}

/** Specificity of one compound selector, or null when it does not match. */
function matchCompound(one: StyleElement, compound: string): Match | null {
  const attrs = one.classes.length > 0 ? { class: one.classes.join(" "), ...one.attrs } : one.attrs;
  const tokens = compound.match(/\*|[.#]?[\w-]+|\[[^\]]*\]|::?[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?/g) ?? [];
  for (const token of tokens) {
    if (token === "*") continue;
    if (token.startsWith(".")) {
      if (!one.classes.includes(token.slice(1))) return null;
      continue;
    }
    if (token.startsWith("[")) {
      const body = token.slice(1, -1);
      const equals = body.indexOf("=");
      const name = equals < 0 ? body : body.slice(0, equals);
      const value = equals < 0 ? undefined : body.slice(equals + 1).replace(/^["']|["']$/g, "");
      if (attrs[name] === undefined) return null;
      if (value !== undefined && attrs[name] !== value) return null;
      continue;
    }
    if (token.startsWith(":")) {
      const name = /^::?([\w-]+)/.exec(token)?.[1] ?? "";
      if (name === "where" || name === "is" || name === "not") {
        const matched = pseudoArguments(token).some((branch) => matchCompound(one, branch) !== null);
        if (name === "not" ? matched : !matched) return null;
        continue;
      }
      if (name === "first-of-type" || name === "first-child") {
        if (one.first !== true) return null;
        continue;
      }
      if (!one.states.includes(name)) return null;
      continue;
    }
    if (one.tag !== token) return null;
  }
  return specificityOfCompound(compound);
}

/** Match a whole selector against an element, or null when it does not apply. */
function matchSelector(selector: string, one: StyleElement): Match | null {
  const { compounds, combinators } = selectorParts(selector);
  const specificity = { a: 0, b: 0 };
  const matched = matchCompound(one, compounds[compounds.length - 1] ?? "");
  if (matched === null) return null;
  specificity.a += matched.a;
  specificity.b += matched.b;
  let scope: StyleElement | undefined = one;
  for (let index = compounds.length - 2; index >= 0; index -= 1) {
    const combinator = combinators[index] ?? " ";
    const compound = compounds[index] ?? "";
    if (combinator === ">") {
      scope = scope?.parent;
      const direct = scope === undefined ? null : matchCompound(scope, compound);
      if (direct === null) return null;
      specificity.a += direct.a;
      specificity.b += direct.b;
      continue;
    }
    let found: Match | null = null;
    let ancestor = scope?.parent;
    while (ancestor !== undefined && found === null) {
      found = matchCompound(ancestor, compound);
      if (found === null) ancestor = ancestor.parent;
    }
    if (found === null) return null;
    scope = ancestor;
    specificity.a += found.a;
    specificity.b += found.b;
  }
  return specificity;
}

/** Parse a rule body into its declarations, later duplicates winning. */
export function declarationsOf(body: string): Map<string, string> {
  const declared = new Map<string, string>();
  for (const part of body.split(";")) {
    const index = part.indexOf(":");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length > 0 && value.length > 0) declared.set(name, value);
  }
  return declared;
}

/** One theme's complete token map: light, or light overridden by dark. */
export function themeTokens(style: string, theme: "light" | "dark"): ReadonlyMap<string, string> {
  const dark = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(style);
  assert.ok(dark !== null, "the stylesheet overrides colour tokens for the dark theme");
  const light = /(?:^|[}]):root\{([^}]*)\}/.exec(style);
  assert.ok(light !== null, "the stylesheet declares the default tokens on :root");
  const read = (block: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const part of block.split(";")) {
      const index = part.indexOf(":");
      if (index < 0) continue;
      const name = part.slice(0, index).trim();
      if (!name.startsWith("--")) continue;
      map.set(name, part.slice(index + 1).trim());
    }
    return map;
  };
  return theme === "light" ? read(light![1] ?? "") : new Map([...read(light![1] ?? ""), ...read(dark![1] ?? "")]);
}

/** Resolve every `var()` of a declaration value through a token map. */
export function resolveValue(value: string, tokens: ReadonlyMap<string, string>): string {
  const resolved = value.replace(/var\((--[A-Za-z0-9-]+)\)/g, (whole, name: string) => tokens.get(name) ?? whole);
  return resolved === value ? value : resolveValue(resolved, tokens);
}

/** The winning declarations for one element, with shorthands expanded. */
export function winningDeclarations(
  style: string,
  one: StyleElement,
  width: number,
  theme: "light" | "dark",
): Map<string, string> {
  const winners = new Map<string, { value: string; a: number; b: number; order: number; from: string }>();
  // `order` counts declarations in source order, so a later declaration in the
  // same rule also beats an earlier one at equal specificity.
  let order = 0;
  const set = (property: string, value: string, specificity: Match, at: number): void => {
    const held = winners.get(property);
    if (
      held !== undefined &&
      (held.a > specificity.a ||
        (held.a === specificity.a && held.b > specificity.b) ||
        (held.a === specificity.a && held.b === specificity.b && held.order >= at))
    ) {
      return;
    }
    winners.set(property, { value, a: specificity.a, b: specificity.b, order: at, from: property });
  };
  // A border shorthand sets each side's width, style and colour as longhands,
  // and each derived longhand enters the same winner comparison as a written
  // one, carrying the shorthand's own specificity and source order. The
  // shorthand entry itself stays visible.
  const BORDER_PARTS: Readonly<Record<string, readonly string[]>> = {
    border: ["top", "right", "bottom", "left"],
    "border-block": ["top", "bottom"],
    "border-inline": ["left", "right"],
    "border-top": ["top"],
    "border-right": ["right"],
    "border-bottom": ["bottom"],
    "border-left": ["left"],
  };
  const tokens = themeTokens(style, theme);
  const setBorder = (property: string, source: string, sides: readonly string[], specificity: Match): void => {
    // A shorthand's width may name a token; the token map the page serves
    // resolves it here, so `border-top:var(--space-0) solid var(--divider)`
    // competes with a real zero width and keeps the divider as its colour
    // rather than mistaking the width token for the colour.
    const parts = source.split(/\s+/);
    const resolved = resolveValue(source, tokens).split(/\s+/);
    let width: string | undefined;
    let style_: string | undefined;
    let colour: string | undefined;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? "";
      const value = resolved[index] ?? part;
      if (style_ === undefined && /^(none|hidden|dotted|dashed|solid|double)$/.test(part)) {
        style_ = part;
        continue;
      }
      if (width === undefined && /^-?(?:\d|\.\d)/.test(value)) {
        width = value;
        continue;
      }
      if (colour === undefined && part.length > 0) colour = part;
    }
    const widthValue = width ?? "0";
    const styleValue = style_ ?? "none";
    const colourValue = colour ?? "currentColor";
    // A side shorthand that resets a width to zero (the spacing token resolves
    // to `0`) does not erase an edge another shorthand already draws: the
    // client-pair reset keeps the panel's own hairline. A later rule of the same
    // property — the last row's own `border-bottom:0` — still wins.
    const zero = (value: string): boolean => /^-?(?:0+(?:\.0+)?|\.0+)(?:px|rem|em|%)?$/.test(value.trim());
    for (const side of sides) {
      const name = `border-${side}-width`;
      const held = winners.get(name);
      const reset = zero(widthValue) && held !== undefined && held.from !== property;
      if (!reset) {
        set(name, widthValue, specificity, (order += 1));
        winners.get(name)!.from = property;
      }
      set(`border-${side}-style`, styleValue, specificity, (order += 1));
      winners.get(`border-${side}-style`)!.from = property;
      set(`border-${side}-color`, colourValue, specificity, (order += 1));
      winners.get(`border-${side}-color`)!.from = property;
    }
  };
  for (const rule of parseRules(style)) {
    if (!mediaApplies(rule.media, width, theme)) continue;
    let specificity: Match | null = null;
    for (const selector of rule.selectors) {
      const match = matchSelector(selector, one);
      if (match !== null && (specificity === null || match.a > specificity.a || (match.a === specificity.a && match.b > specificity.b))) {
        specificity = match;
      }
    }
    if (specificity === null) continue;
    for (const [property, value] of declarationsOf(rule.body)) {
      set(property, value, specificity, (order += 1));
      const sides = BORDER_PARTS[property];
      if (sides !== undefined) setBorder(property, value, sides, specificity);
    }
  }
  // A shorthand fills in the longhands it sets; a longhand the sheet states for
  // the element itself wins over the shorthand's own value.
  const expand = (source: string, property: string, sides: readonly string[]): void => {
    const parts = source.split(/\s+/);
    const boxSides: Record<string, string> = {
      [sides[0]!]: parts[0] ?? "0",
      [sides[1]!]: parts[1] ?? parts[0] ?? "0",
      [sides[2]!]: parts[2] ?? parts[0] ?? "0",
      [sides[3]!]: parts[3] ?? parts[1] ?? parts[2] ?? parts[0] ?? "0",
    };
    for (const [name, value] of Object.entries(boxSides)) {
      if (!winners.has(name)) winners.set(name, { value, a: 0, b: 0, order: -1, from: property });
    }
    void property;
  };
  const padding = winners.get("padding")?.value;
  if (padding !== undefined) expand(padding, "padding", ["padding-top", "padding-right", "padding-bottom", "padding-left"]);
  const margin = winners.get("margin")?.value;
  if (margin !== undefined) expand(margin, "margin", ["margin-top", "margin-right", "margin-bottom", "margin-left"]);
  const result = new Map<string, string>();
  for (const [property, winner] of winners) result.set(property, winner.value);
  return result;
}

/** The effective declarations for one element, resolved through the theme. */
export function effectiveCss(
  style: string,
  one: StyleElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): Map<string, string> {
  const tokens = themeTokens(style, options.theme);
  const resolved = new Map<string, string>();
  for (const [property, value] of winningDeclarations(style, one, options.width, options.theme)) {
    resolved.set(property, resolveValue(value, tokens));
  }
  return resolved;
}

/** The px length of a resolved length value such as `1.5rem` or `50px`. */
export function pxOf(value: string): number {
  const match = /^(-?[\d.]+)(px|rem)?$/.exec(value.trim());
  assert.ok(match !== null, `expected a length, got ${value}`);
  const number = Number(match![1]);
  return match![2] === "rem" ? number * 16 : number;
}

/**
 * The declarations an element actually inherits, read through the ancestor
 * chain the served markup puts around it: an inherited property such as the
 * ink or the weight is taken from the nearest ancestor that states it, and a
 * chain that states none falls back to the shared `body` rule. So a title is
 * measured by the colour and weight a browser hands it, not by the rule that
 * happens to name it.
 */
export function inheritedCss(
  style: string,
  one: StyleElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
  properties: readonly string[] = ["color", "font-weight"],
): Map<string, string> {
  const resolved = new Map<string, string>();
  const root = effectiveCss(style, styleElement("body"), options);
  for (const property of properties) {
    let scope: StyleElement | undefined = one;
    let value: string | undefined;
    while (scope !== undefined && value === undefined) {
      value = effectiveCss(style, scope, options).get(property);
      scope = scope.parent;
    }
    const found = value ?? root.get(property);
    if (found !== undefined) resolved.set(property, found);
  }
  return resolved;
}

/** The frame of one element in a named interaction state, as a browser styles it. */
export function statefulFrame(element: PageElement, states: readonly string[]): StyleElement {
  return { ...frameOf(element), states };
}

/** How one element reads: the ink it takes and the weight it carries. */
export interface Presentation {
  readonly colour: string;
  readonly weight: string;
}

/** One link's presentation at rest, after a visit, on hover and on keyboard focus. */
export interface LinkStates {
  readonly rest: Presentation;
  readonly visited: Presentation;
  readonly hover: Presentation;
  readonly focus: Presentation;
}

/** One element's ink and weight, resolved through its ancestors, at that state. */
export function presentationOf(
  style: string,
  one: StyleElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): Presentation {
  const css = inheritedCss(style, one, options);
  return { colour: css.get("color") ?? "", weight: css.get("font-weight") ?? "" };
}

/** Every interaction state one link is read in, at one width and theme. */
export function linkStates(
  style: string,
  element: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): LinkStates {
  const read = (states: readonly string[]): Presentation =>
    presentationOf(style, statefulFrame(element, states), options);
  return {
    rest: read([]),
    visited: read(["visited"]),
    hover: read(["hover"]),
    focus: read(["focus-visible"]),
  };
}

/** True when a presentation takes the theme's own body ink at title weight. */
export function readsAsTitle(
  style: string,
  presentation: Presentation,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): boolean {
  const tokens = themeTokens(style, options.theme);
  const ink = tokens.get("--text");
  const semibold = Number(tokens.get("--weight-semibold") ?? "600");
  return ink !== undefined && presentation.colour === ink && Number(presentation.weight) >= semibold;
}

/** True when two presentations are told apart by their ink or by their weight. */
export function distinguishable(one: Presentation, other: Presentation): boolean {
  return one.colour !== other.colour || Number(one.weight) !== Number(other.weight);
}

/** The treatment one control carries: the role it names and the cues it shows. */
export interface ActionTreatment {
  /** The action role the element names, such as `action-primary`; "" for none. */
  readonly role: string;
  /** True when the control is a filled surface in the theme's accent. */
  readonly filled: boolean;
  /** True when the control draws its own visible edge. */
  readonly outlined: boolean;
  /** True when the control's word is the theme's accent and it draws no edge. */
  readonly accent: boolean;
}

const ACTION_ROLES = ["action-primary", "action-secondary", "action-danger", "secondary-add"] as const;

/** How one control reads as an action at rest, at the requested width and theme. */
export function actionTreatment(
  style: string,
  element: StyleElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): ActionTreatment {
  const role = ACTION_ROLES.find((name) => element.classes.includes(name)) ?? "";
  const css = effectiveCss(style, element, options);
  const tokens = themeTokens(style, options.theme);
  const accent = tokens.get("--accent");
  const presentation = presentationOf(style, element, options);
  const border = pxOfSafely(css.get("border-top-width"));
  return {
    role,
    filled: css.get("background-color") === accent || css.get("background") === accent,
    outlined: border !== undefined && border > 0 && css.get("border-top-style") === "solid",
    accent: accent !== undefined && presentation.colour === accent,
  };
}

/** True when the control names an action role and shows one of its cues. */
export function recognisableAction(treatment: ActionTreatment): boolean {
  return treatment.role !== "" && (treatment.filled || treatment.outlined || treatment.accent);
}

/** One title beside the control that competes with it, read as a reader meets them. */
export interface PairReading {
  /** The record title's own ink and weight at rest. */
  readonly title: Presentation;
  /** The title's presentation after a visit. */
  readonly visited: Presentation;
  /** The other control's ink and weight at rest. */
  readonly other: Presentation;
  /** True when the title takes the body ink at title weight. */
  readonly titleReads: boolean;
  /** True when the title is still the body ink after a visit. */
  readonly visitedReads: boolean;
  /** True when the title and the other control differ in ink or in weight. */
  readonly distinct: boolean;
  /**
   * True when a reader can still tell the two apart where an outlined action
   * shares the reading ink with the title: either the inks or weights differ,
   * or the title draws no control surface while the other one does.
   */
  readonly toldApart: boolean;
  /** How the title itself reads as a control: it draws none on a record name. */
  readonly titleTreatment: ActionTreatment;
  /** How the other control reads as an action. */
  readonly action: ActionTreatment;
}

/**
 * One record title compared with the control beside it: the title's ink and
 * weight at rest and after a visit, the other control's at rest, and whether a
 * reader can tell the two apart and still see the other as an action.
 */
export function pairReading(
  style: string,
  title: PageElement,
  other: PageElement,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): PairReading {
  const states = linkStates(style, title, options);
  const otherStates = linkStates(style, other, options);
  const titleTreatment = actionTreatment(style, frameOf(title), options);
  const action = actionTreatment(style, frameOf(other), options);
  const distinct = distinguishable(states.rest, otherStates.rest);
  return {
    title: states.rest,
    visited: states.visited,
    other: otherStates.rest,
    titleReads: readsAsTitle(style, states.rest, options),
    visitedReads: readsAsTitle(style, states.visited, options),
    distinct,
    toldApart: distinct || (recognisableAction(action) && !recognisableAction(titleTreatment)),
    titleTreatment,
    action,
  };
}

/** A resolved length in px, or undefined when the value states none. */
function pxOfSafely(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  try {
    return pxOf(value);
  } catch {
    return undefined;
  }
}

/**
 * One rendered element as the frame a selector matches: its tag, its classes
 * and attributes as written, and the parent chain the document actually puts
 * around it. So a rule is measured against the markup that was served rather
 * than against a hand-built stand-in.
 */
export function frameOf(element: PageElement): StyleElement {
  const parent = element.ancestors[element.ancestors.length - 1];
  const siblings = parent === undefined ? [] : parent.children.filter((child) => child.tag === element.tag);
  return styleElement(element.tag, {
    classes: (attrOf(element, "class") ?? "").split(/\s+/).filter((name) => name !== ""),
    attrs: Object.fromEntries(element.attrs.map((one) => [one.name, one.value])),
    first: siblings[0] === element,
    parent: parent === undefined ? undefined : frameOf(parent),
  });
}
