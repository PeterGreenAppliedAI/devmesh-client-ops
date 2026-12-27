/**
 * The served styling of the grouped record forms, the primary/secondary action
 * anchors and the Archive disclosure: what a reader actually gets from the
 * pages the application registers, not from a detached declaration.
 *
 * The suite seeds one populated workspace (a client, an engagement, a project
 * with a 200-character unbroken name and a task assigned to it), fetches the
 * pages over ordinary loopback HTTP, and then evaluates the emitted stylesheet
 * the way a browser would: it walks the rules in document order, keeps only the
 * ones whose media query applies at the tested width and theme, matches the
 * selectors against the real markup (including link and focus state), resolves
 * `var()` through the emitted token map and picks the winner by specificity and
 * source order. Padding is read through its shorthand, and text colours are
 * checked against the nearest painted background of the element in question.
 *
 * The three regression cases are independent: removing the primary anchor's
 * padding, the fieldset's shrinkability or the Archive summary's target each
 * fails one of them on its own.
 */
import assert from "node:assert/strict";
import type { Locator } from "playwright-core";
import { readForm, type FormPage } from "./form-page.ts";
import { readArchived, readCollection } from "./collection-page.ts";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, actionLink, link, secondaryLink, uiLink } from "../src/html.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";
import { ClientPage } from "./client-page.ts";
import { readRecord } from "./record-page.ts";
import { readMain, readShell } from "./shell-page.ts";
import { readTranscript } from "./transcript-page.ts";
import { homeField, readHome, type Home, type HomeRow } from "./home-groups.ts";
import {
  accumulatedInlineEdges,
  browserStyles,
  computedPixel,
  computedStyle,
  computedTokens,
  LAYOUT_EPSILON,
  focusedStyle,
  hoverStyle,
  isPaintedColor,
  renderedBox,
  restingStyle,
  sameComputedColor,
  swapLinkAndVisited,
  tallyLayout,
  type BrowserPage,
  type Theme,
} from "./browser-styles.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { stylesheetBlocks } from "./stylesheet.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The file-scoped lazy Chromium fixture this suite shares. */
const browserFixture = browserStyles();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "grouped-form-style-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Every applied stylesheet of a document, in cascade order. */
function styleBlocks(html: string): string[] {
  return [...stylesheetBlocks(html)];
}

/**
 * Every anchor the application's templates build themselves, as
 * `file:line:<a …>` in document order. The shared renderer's own construction
 * is excluded; everything else is a template's direct markup and must be
 * justified.
 */
function directAnchors(): { file: string; markup: string }[] {
  const found: { file: string; markup: string }[] = [];
  for (const entry of readdirSync(new URL("../src", import.meta.url))) {
    if (!entry.endsWith(".ts") || entry === "html.ts") continue;
    for (const text of readFileSync(new URL(`../src/${entry}`, import.meta.url), "utf8").split("\n")) {
      const at = text.indexOf("<a ");
      if (at >= 0) {
        const rest = text.slice(at);
        const end = rest.indexOf(">");
        found.push({ file: `src/${entry}`, markup: rest.slice(0, end < 0 ? rest.length : end + 1) });
      }
    }
  }
  return found;
}



/** The 200-character unbroken project name the fixture stores. */
const LONG_PROJECT_NAME = "Project" + "z".repeat(193);
assert.equal(LONG_PROJECT_NAME.length, 200, "the project name is 200 characters");
assert.ok(!/\s/.test(LONG_PROJECT_NAME) && !/[-_/]/.test(LONG_PROJECT_NAME), "the name is one unbroken token");

/** The stored values of one seeded workspace. */
interface Seed {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly meetingId: string;
}

async function seed(store: Store): Promise<Seed> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery", objectives: "Grow recurring revenue" });
  const project = await store.createProject({ engagementId: engagement.id, name: LONG_PROJECT_NAME });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Review plan",
    status: "open",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Kickoff",
    date: "2026-01-20",
  });
  return { clientId: client.id, engagementId: engagement.id, projectId: project.id, taskId: task.id, meetingId: meeting.id };
}

/**
 * The border box of the one label a control associates with itself through the
 * browser's own `labels` list, so a clearance check reads the words a person
 * sees beside the field rather than a guessed selector.
 */
async function associatedLabelBox(
  control: Locator,
  what: string,
): Promise<{ readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number }> {
  const rect = await control.evaluate((element) => {
    const labels = (element as HTMLInputElement).labels;
    if (labels === null || labels.length !== 1) return null;
    const box = labels[0]!.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
  });
  assert.ok(rect !== null, `${what}: the control has exactly one associated label`);
  return rect!;
}

/** The submitted values of one served form, read from its own controls. */
function formValues(document: string): Record<string, string> {
  return { ...readForm(document).values };
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The page's one form, as the reader reads it. */
function formOf(document: string): FormPage {
  return readForm(document);
}

// ---------------------------------------------------------------------------
// The emitted stylesheet, parsed for the cascade
// ---------------------------------------------------------------------------

interface Rule {
  readonly selectors: readonly string[];
  readonly body: string;
  readonly media: string | null;
  readonly order: number;
}

/** Split a stylesheet into its rules, recording each one's media context. */
function parseRules(style: string): Rule[] {
  const rules: Rule[] = [];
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
    rules.push({
      // The alternatives of one selector list, split on its top-level commas
      // only: a comma inside a functional pseudo-class, as `:is(.a,.b)`
      // carries, stays inside that one alternative.
      selectors: splitSelectorList(style.slice(index, brace)),
      body: style.slice(brace + 1, end),
      media: stack[stack.length - 1],
      order: (order += 1),
    });
    index = end + 1;
  }
  return rules;
}

/** The alternatives of one selector list, split on its top-level commas. */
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

/** The body of the one rule with exactly these selectors, in source order. */
function rule(style: string, selectors: string): string {
  const wanted = selectors.split(",").map((part) => part.trim());
  const found = parseRules(style).find(
    (one) => one.selectors.length === wanted.length && one.selectors.every((selector, index) => selector === wanted[index]),
  );
  assert.ok(found !== undefined, `the stylesheet has a ${selectors} rule`);
  return found.body;
}

/** The first value of one declaration in a rule body. */
function declaration(body: string, property: string): string {
  const value = declarationsOf(body).get(property);
  assert.ok(value !== undefined, `the rule states ${property}`);
  return value;
}

/** True when one media query applies at the width and theme under test. */
function mediaApplies(query: string | null, width: number, theme: "light" | "dark"): boolean {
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

/** One element of the served markup, with the ancestors a selector can read. */
interface Element {
  readonly tag: string;
  readonly classes: readonly string[];
  readonly attrs: Readonly<Record<string, string>>;
  readonly states: readonly string[];
  /** True when the element is its parent's first child of its own tag. */
  readonly first?: boolean;
  readonly parent?: Element;
}

function element(
  tag: string,
  options: {
    readonly classes?: readonly string[];
    readonly attrs?: Readonly<Record<string, string>>;
    readonly states?: readonly string[];
    readonly first?: boolean;
    readonly parent?: Element;
  } = {},
): Element {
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
function shell(parent: Element = element("body")): Element {
  return element("main", {
    attrs: { id: "main" },
    parent: element("div", { classes: ["content"], parent: element("div", { classes: ["layout"], parent }) }),
  });
}

/** The markup of an anchor as the element a selector matches. */
function anchor(markup: string, parent: Element): Element {
  const attrs: Record<string, string> = {};
  for (const match of markup.matchAll(/([\w-]+)="([^"]*)"/g)) {
    if (match[1] === "class") continue;
    attrs[match[1]] = unescapeHtml(match[2]);
  }
  const classes = unescapeHtml(/class="([^"]*)"/.exec(markup)?.[1] ?? "").split(/\s+/).filter(Boolean);
  return element("a", { classes, attrs, parent });
}

interface Match {
  readonly a: number;
  readonly b: number;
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

/**
 * Specificity of one compound selector, read from its own parts and computed
 * whether or not the element they describe matches. `:not()` and `:is()` take
 * the specificity of their most specific argument and `:where()` adds none.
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
function matchCompound(one: Element, compound: string): Match | null {
  // A class the markup sets is also a `class` attribute, so `[class]` sees it.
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
        // The match is decided by the arguments; the specificity below is not.
        const matched = pseudoArguments(token).some((branch) => matchCompound(one, branch) !== null);
        if (name === "not" ? matched : !matched) return null;
        continue;
      }
      // `:first-of-type` and `:first-child` are read from the marker the test
      // sets on an element the served markup puts first among its siblings.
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
function matchSelector(selector: string, one: Element): Match | null {
  const { compounds, combinators } = selectorParts(selector);
  const specificity = { a: 0, b: 0 };
  const matched = matchCompound(one, compounds[compounds.length - 1] ?? "");
  if (matched === null) return null;
  specificity.a += matched.a;
  specificity.b += matched.b;
  let scope: Element | undefined = one;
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
function declarationsOf(body: string): Map<string, string> {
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

/** The winning declarations for one element, with the shorthand padding expanded. */
function winningDeclarations(style: string, one: Element, width: number, theme: "light" | "dark"): Map<string, string> {
  const winners = new Map<string, { value: string; a: number; b: number; order: number }>();
  const set = (property: string, value: string, specificity: Match, order: number): void => {
    const held = winners.get(property);
    if (
      held !== undefined &&
      (held.a > specificity.a ||
        (held.a === specificity.a && held.b > specificity.b) ||
        (held.a === specificity.a && held.b === specificity.b && held.order > order))
    ) {
      return;
    }
    winners.set(property, { value, a: specificity.a, b: specificity.b, order });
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
      set(property, value, specificity, rule.order);
    }
  }
  // The `padding` shorthand sets the four sides; a later longhand still wins.
  const shorthand = winners.get("padding")?.value;
  if (shorthand !== undefined) {
    const parts = shorthand.split(/\s+/);
    const sides: Record<string, string> = {
      "padding-top": parts[0] ?? "0",
      "padding-right": parts[1] ?? parts[0] ?? "0",
      "padding-bottom": parts[2] ?? parts[0] ?? "0",
      "padding-left": parts[3] ?? parts[1] ?? parts[0] ?? "0",
    };
    for (const [property, value] of Object.entries(sides)) {
      if (!winners.has(property)) {
        winners.set(property, { value, a: 0, b: 0, order: -1 });
      }
    }
  }
  // The `margin` shorthand fills in the longhands it sets, but a longhand the
  // element states for itself always wins over the shorthand.
  const margin = winners.get("margin")?.value;
  if (margin !== undefined) {
    const parts = margin.split(/\s+/);
    const sides: Record<string, string> = {
      "margin-top": parts[0] ?? "0",
      "margin-right": parts[1] ?? parts[0] ?? "0",
      "margin-bottom": parts[2] ?? parts[0] ?? "0",
      "margin-left": parts[3] ?? parts[1] ?? parts[0] ?? "0",
    };
    for (const [property, value] of Object.entries(sides)) {
      if (!winners.has(property)) winners.set(property, { value, a: 0, b: 0, order: -1 });
    }
  }
  // The `background` shorthand paints the fill the `background-color` longhand
  // reads; a colour token or hex is the painted colour the text sits on.
  const fill = winners.get("background")?.value;
  if (fill !== undefined && !winners.has("background-color")) {
    winners.set("background-color", { value: fill, a: 0, b: 0, order: -1 });
  }
  // The `border` shorthand and `border-inline`/`border-block` set their sides.
  const expandBorder = (source: string, sides: readonly string[]): void => {
    const parts = source.split(/\s+/);
    const width = parts.find((part) => /^\d/.test(part)) ?? "0";
    const style_ =
      parts.find((part) => /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/.test(part)) ?? "none";
    const colour = parts.find((part) => part.startsWith("var(") || part.startsWith("#")) ?? "currentColor";
    for (const side of sides) {
      if (winners.has(`${side}-width`)) continue;
      winners.set(`${side}-width`, { value: width, a: 0, b: 0, order: -1 });
      winners.set(`${side}-style`, { value: style_, a: 0, b: 0, order: -1 });
      winners.set(`${side}-color`, { value: colour, a: 0, b: 0, order: -1 });
    }
  };
  const border = winners.get("border")?.value;
  if (border !== undefined) expandBorder(border, ["border-top", "border-right", "border-bottom", "border-left"]);
  const borderInline = winners.get("border-inline")?.value;
  if (borderInline !== undefined) expandBorder(borderInline, ["border-left", "border-right"]);
  const borderBlock = winners.get("border-block")?.value;
  if (borderBlock !== undefined) expandBorder(borderBlock, ["border-top", "border-bottom"]);
  const result = new Map<string, string>();
  for (const [property, winner] of winners) result.set(property, winner.value);
  return result;
}

/** The effective declarations for an element, resolved through the theme. */
function effectiveCss(
  style: string,
  one: Element,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): Map<string, string> {
  const tokens = themeTokens(style, options.theme);
  const resolved = new Map<string, string>();
  for (const [property, value] of winningDeclarations(style, one, options.width, options.theme)) {
    resolved.set(property, resolveValue(value, tokens));
  }
  return resolved;
}

interface TokenMaps {
  readonly base: ReadonlyMap<string, string>;
  readonly dark: ReadonlyMap<string, string>;
}

/** The emitted token maps: the light palette and the dark override. */
function tokenMaps(style: string): TokenMaps {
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
  return { base: read(light![1] ?? ""), dark: read(dark![1] ?? "") };
}

/** One theme's complete token map: light, or light overridden by dark. */
function themeTokens(style: string, theme: "light" | "dark"): ReadonlyMap<string, string> {
  const maps = tokenMaps(style);
  return theme === "light" ? maps.base : new Map([...maps.base, ...maps.dark]);
}

/** Resolve every `var()` of a declaration value. */
function resolveValue(value: string, tokens: ReadonlyMap<string, string>): string {
  const resolved = value.replace(/var\((--[A-Za-z0-9-]+)\)/g, (whole, name: string) => tokens.get(name) ?? whole);
  return resolved === value ? value : resolveValue(resolved, tokens);
}

/** The px length of a resolved length value. */
function px(value: string): number {
  const match = /^(-?[\d.]+)(px|rem)?$/.exec(value.trim());
  assert.ok(match !== null, `expected a length, got ${value}`);
  const number = Number(match![1]);
  return match![2] === "rem" ? number * 16 : number;
}

/** A `#rrggbb` colour's channels. */
function rgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  assert.equal(value.length, 6, `expected a six-digit hex colour, got ${hex}`);
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance of an sRGB colour. */
function luminance(hex: string): number {
  const channels = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

/** WCAG contrast ratio between two colours. */
function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * The nearest painted background of an element: its own `background` if it sets
 * one, otherwise the first ancestor that does. The shell's ground is the last
 * painted surface, so a page always has one.
 */
function paintedBackground(
  style: string,
  one: Element,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): string {
  let scope: Element | undefined = one;
  while (scope !== undefined) {
    const css = effectiveCss(style, scope, options);
    const painted = css.get("background-color") ?? css.get("background") ?? "";
    const hex = /#[0-9a-f]{6}/i.exec(painted)?.[0];
    if (hex !== undefined) return hex;
    scope = scope.parent;
  }
  assert.fail("the element has a painted background");
}

/**
 * The text colour an element paints, taking the inherited colour from its
 * ancestors when it states none itself, so a legend or a label is measured on
 * the colour it actually renders.
 */
function textColour(
  style: string,
  one: Element,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): string {
  let scope: Element | undefined = one;
  while (scope !== undefined) {
    const css = effectiveCss(style, scope, options);
    const hex = /#[0-9a-f]{6}/i.exec(css.get("color") ?? "")?.[0];
    if (hex !== undefined) return hex;
    scope = scope.parent;
  }
  const fallback = themeTokens(style, options.theme).get("--text") ?? "";
  assert.match(fallback, /^#[0-9a-f]{6}$/i, "the shell inherits its text colour from the --text token");
  return fallback;
}

const THEMES = ["light", "dark"] as const;
const WIDTHS = [390, 1366] as const;

// ---------------------------------------------------------------------------
// The served pages
// ---------------------------------------------------------------------------

/** The repository root, for the template-level invariants below. */
const REPO = new URL("..", import.meta.url);

/**
 * Every anchor a template builds itself rather than handing to the shared
 * renderer, with the reason: an attribute the plain renderer does not carry
 * (`aria-current`, `rel`) or richer content than one escaped label (a `time`
 * element, a skip link's own class). The list is asserted as an exact set, so a
 * new hand-built anchor in any application file fails the suite until it is
 * either routed through a helper or listed with its reason.
 */
const EXPECTED_DIRECT_ANCHORS = [
  { file: "src/kanban-pages.ts", markup: '<a href="${escapeHtml(href)}"${now} class="ui-link" data-action="scope">' },
  { file: "src/layout.ts", markup: '<a href="${escapeHtml(item.href)}"${current ? \' aria-current="page"\' : ""} class="ui-link">' },
  { file: "src/layout.ts", markup: '<a href="/clients/${encodeURIComponent(client.id)}"${current}${tone} class="ui-link">' },
  { file: "src/layout.ts", markup: '<a class="${cls}" href="/">' },
  { file: "src/transcript-import-pages.ts", markup: '<a href="/meetings/${escapeHtml(encodeURIComponent(meetingId))}"${cls}>' },
  { file: "src/transcript-source-pages.ts", markup: '<a rel="prev" href="${escapeHtml(sourcePageHref(meetingId, source.transcriptId, source.sourceId, page - 1))}" class="ui-link">' },
  { file: "src/transcript-source-pages.ts", markup: '<a rel="next" href="${escapeHtml(sourcePageHref(meetingId, source.transcriptId, source.sourceId, page + 1))}" class="ui-link">' },
  { file: "src/transcript-source-pages.ts", markup: '<a rel="prev" href="${escapeHtml(href)}" class="ui-link">' },
  { file: "src/transcript-source-pages.ts", markup: '<a rel="next" href="${escapeHtml(href)}" class="ui-link">' },
];

interface Served {
  readonly style: string;
  /** The Tasks document's own stylesheet additions, after the shell's own. */
  readonly ownStyle: string;
  readonly tasksList: string;
  readonly clientsList: string;
  readonly clientDetail: string;
  readonly engagementDetail: string;
  readonly projectDetail: string;
  readonly taskDetail: string;
  readonly meetingDetail: string;
  readonly taskEdit: string;
  readonly taskCorrection: string;
  readonly transcriptImport: string;
  /** The engagement edit page: the approved Engagement details card. */
  readonly engagementEdit: string;
  readonly clientCreate: string;
  readonly home: string;
  readonly kanban: string;
  readonly archived: string;
  readonly createChooser: string;
  /** The seeded meeting's page once it lists an imported source row. */
  readonly meetingSources: string;
  /** The second page of that source's passages, a served middle-page pager. */
  readonly passagesSecond: string;
}

/**
 * The short paragraphs an imported source is split into, one per passage: 41
 * rows fill two 20-row pages and leave one, so the reader serves a middle page
 * carrying both relations and both counts.
 */
const LINES = Array.from({ length: 41 }, (_, index) => `Line ${String(index + 1).padStart(2, "0")}`).join("\n\n");

/** Every page this suite reads, fetched once from one seeded workspace. */
async function served(): Promise<Served> {
  const server = await running();
  try {
    const ids = await seed(server.store);
    const page = async (path: string): Promise<string> => {
      const reply = await send(server.origin, { path });
      assert.equal(reply.status, 200, path);
      return reply.body;
    };
    const taskEdit = await page(`/tasks/${ids.taskId}/edit`);
    const submitted = formValues(taskEdit);
    submitted.title = "   ";
    const refused = await send(server.origin, {
      method: "POST",
      path: `/tasks/${ids.taskId}/edit`,
      form: submitted,
    });
    assert.equal(refused.status, 400, "an empty title is refused with the correction page");
    // Archive the seeded client so its task is hidden through an archived
    // ancestor: the Archived page then emits a row whose record title and
    // whose explanatory prose links are direct children of the same `li.row`.
    await server.store.setArchived("client", ids.clientId, true);
    const archivedPage = await page("/archived");
    await server.store.setArchived("client", ids.clientId, false);
    const tasksList = await page("/tasks");
    // The Tasks document emits the shell's stylesheet first and its own
    // additions after it, so the shared rules are read from the first block and
    // the document's own rules from the rest.
    const blocks = styleBlocks(tasksList);
    assert.ok(blocks.length >= 1, "the served page carries its inline stylesheets");
    assert.equal(blocks[0], UI_STYLE, "the served page opens on the shell stylesheet");
    return {
      style: blocks[0] ?? "",
      ownStyle: blocks.slice(1).join(""),
      tasksList,
      clientsList: await page("/clients"),
      clientDetail: await page(`/clients/${ids.clientId}`),
      engagementDetail: await page(`/engagements/${ids.engagementId}`),
      projectDetail: await page(`/projects/${ids.projectId}`),
      taskDetail: await page(`/tasks/${ids.taskId}`),
      meetingDetail: await page(`/meetings/${ids.meetingId}`),
      taskEdit,
      taskCorrection: refused.body,
      transcriptImport: await page(`/engagements/${ids.engagementId}/transcripts/import`),
      engagementEdit: await page(`/engagements/${ids.engagementId}/edit`),
      clientCreate: await page("/clients/new"),
      home: await page("/"),
      kanban: await page("/kanban"),
      archived: archivedPage,
      createChooser: await page("/new/task"),
      ...(await importedPager(server.origin, server.store, ids.meetingId)),
    };
  } finally {
    await server.close();
  }
}

/**
 * Import one source of 21 short paragraphs into the seeded meeting and read the
 * reader's own second passages page, the middle page its pager serves. The
 * meeting page is fetched again afterwards, so its Sources panel names the row
 * that leads to that reader.
 */
async function importedPager(
  origin: string,
  store: Store,
  meetingId: string,
): Promise<{ readonly meetingSources: string; readonly passagesSecond: string }> {
  await transcriptService(store).importTranscript({ kind: "paste", text: LINES }, { meetingId });
  const fetch = async (path: string): Promise<string> => {
    const reply = await send(origin, { path });
    assert.equal(reply.status, 200, path);
    return reply.body;
  };
  const meetingSources = await fetch(`/meetings/${meetingId}`);
  // The meeting record's own Sources row leads to that source's reader; the
  // reader's second page is the middle page of its two-page pager.
  const base = readRecord(meetingSources).sourceNamed("Pasted text").passages;
  const first = await fetch(base);
  const next = readTranscript(first).pager()?.next;
  assert.notEqual(next, undefined, "the imported source is paged, so a middle page is served");
  const target = new URL(next!.href, new URL(base, origin));
  assert.equal(target.pathname, `${base}/page/2`, "the middle page is the reader's second page");
  const passagesSecond = await fetch(`${target.pathname}${target.search}`);
  return { meetingSources, passagesSecond };
}

/** The one anchor of a document with this class, in document order. */
function anchorWithClass(document: string, className: string): string {
  const found = [...document.matchAll(/<(?:a|button)[^>]*>/g)].filter((match) =>
    (/(?:^|\s)class="([^"]*)"/.exec(match[0])?.[1] ?? "").split(/\s+/).includes(className),
  );
  assert.ok(found.length >= 1, `the page carries an ${className} control`);
  return found[0]![0];
}

/**
 * The record header's own labelled Edit anchor, located by the account it
 * belongs to: the client header's secondary action on the client detail, which
 * carries the `Edit <client>` label. Located by role and name so a restyle reads
 * the same.
 */
async function renderedHeaderEdit(view: BrowserPage, at: string) {
  // The record header carries its one labelled Edit action: an anchor in a
  // family with a single header action, or the edit disclosure trigger (a
  // button naming its full form destination) where a family offers several.
  const header = view.locator("[data-client-header], [data-record-header]").first();
  const anchor = header.locator('a[href$="/edit"]').first();
  const trigger = header.locator("[data-edit-href]").first();
  const edit = (await anchor.count()) === 1 ? anchor : trigger;
  assert.equal(await edit.count(), 1, `${at}: the record header carries its one labelled Edit`);
  const text = (await edit.innerText()).replace(/\s+/g, " ").trim();
  assert.match(text, /^Edit /, `${at}: the header Edit names what it edits (${text})`);
  const target =
    (await anchor.count()) === 1
      ? ((await anchor.getAttribute("href")) ?? "")
      : ((await trigger.getAttribute("data-edit-href")) ?? "");
  assert.match(target, /^\/[a-z]+\/[^/]+\/edit$/, `${at}: the header Edit leads to the record's own edit form`);
  return edit;
}

/** The fieldsets and legends of a form, as markup. */
function fieldsetsOf(form: string): string[] {
  return form.match(/<fieldset[\s\S]*?<\/fieldset>/g) ?? [];
}

// ---------------------------------------------------------------------------
// Action links: the primary and secondary anchors
// ---------------------------------------------------------------------------

describe("grouped-form-style: action anchors", () => {
  it("pads the primary Add task anchor and keeps its accent pair in both link states", async () => {
    const pages = await served();
    const markup = anchorWithClass(pages.clientCreate, "action-primary");
    const link = anchor(markup, shell(element("p", { classes: ["primary-action"], parent: shell() })));
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const state = element("a", {
          classes: ["action-primary", "ui-link"],
          attrs: { href: "/tasks/x/edit" },
          states: ["link"],
          parent: link.parent,
        });
        const css = effectiveCss(pages.style, state, { width, theme });
        assert.equal(px(css.get("padding-top") ?? ""), 8, `${theme} ${width}: block padding`);
        assert.equal(px(css.get("padding-bottom") ?? ""), 8, `${theme} ${width}: block padding`);
        assert.equal(px(css.get("padding-left") ?? ""), 16, `${theme} ${width}: inline padding`);
        assert.equal(px(css.get("padding-right") ?? ""), 16, `${theme} ${width}: inline padding`);
        assert.equal(px(css.get("min-width") ?? ""), 44, `${theme} ${width}: minimum width`);
        assert.equal(px(css.get("min-height") ?? ""), 44, `${theme} ${width}: minimum height`);
        assert.equal(css.get("max-width"), "100%", `${theme} ${width}: bounded by the column`);
        assert.equal(css.get("overflow-wrap"), "anywhere", `${theme} ${width}: an unbroken label wraps`);
        // The fill is the accent token, not the page ground: the label sits on
        // the accent in both link states.
        const tokens = themeTokens(pages.style, theme);
        const background = css.get("background-color") ?? "";
        assert.equal(background, tokens.get("--accent"), `${theme} ${width}: the accent fill is painted`);
        const foreground = css.get("color") ?? "";
        assert.equal(foreground, tokens.get("--on-accent"), `${theme} ${width}: on-accent text`);
        assert.ok(contrast(foreground, background) >= 4.5, `${theme} ${width}: the label contrasts with its fill`);
        // The visited state keeps the same pair rather than the link colour.
        const visited = element("a", { classes: ["action-primary", "ui-link"], states: ["visited"], parent: link.parent });
        const visitedCss = effectiveCss(pages.style, visited, { width, theme });
        assert.equal(visitedCss.get("color"), foreground, `${theme} ${width}: visited keeps its pair`);
      }
    }
  });

  it("pads and outlines the client page's secondary Add task anchor", async () => {
    const pages = await served();
    const markup = anchorWithClass(pages.clientDetail, "action-secondary");
    const link = anchor(markup, shell(element("p", { parent: shell() })));
    const href = link.attrs["href"] ?? "";
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const state = element("a", { classes: ["action-secondary", "ui-link"], attrs: { href }, states: ["link"], parent: link.parent });
        const css = effectiveCss(pages.style, state, { width, theme });
        assert.equal(px(css.get("padding-top") ?? ""), 8, `${theme} ${width}: block padding`);
        assert.equal(px(css.get("padding-left") ?? ""), 16, `${theme} ${width}: inline padding`);
        assert.ok(px(css.get("min-width") ?? "") >= 24, `${theme} ${width}: minimum width`);
        assert.ok(px(css.get("min-height") ?? "") >= 24, `${theme} ${width}: minimum height`);
        assert.equal(css.get("border-top-style"), "solid", `${theme} ${width}: an outlined boundary`);
        assert.equal(px(css.get("border-top-width") ?? ""), 1, `${theme} ${width}: a one pixel boundary`);
        const background = paintedBackground(pages.style, state, { width, theme });
        const border = css.get("border-top-color") ?? "";
        // The boundary clears 3:1 against its own surface, and the label 4.5:1.
        assert.ok(contrast(border, background) >= 3, `${theme} ${width}: the boundary contrasts with its surface`);
        assert.ok(contrast(textColour(pages.style, state, { width, theme }), background) >= 4.5, `${theme} ${width}: the label contrasts`);
        const visited = element("a", { classes: ["action-secondary", "ui-link"], states: ["visited"], parent: link.parent });
        assert.equal(effectiveCss(pages.style, visited, { width, theme }).get("color"), css.get("color"));
      }
    }
  });

  it("keeps inactive destinations readable on both navigation surfaces", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        // The phone bar is the navy surface and the phone Menu's contents sit on
        // it, so an inactive destination opened there takes the navigation ink
        // and clears 4.5:1 against the bar. Above the 901 px switch the same
        // disclosure opens into the white top bar, where the body ink applies.
        const masthead = element("header", {
          classes: ["masthead", "app-header"],
          parent: element("div", { classes: ["layout"] }),
        });
        const menu = element("details", { attrs: { open: "" }, classes: ["phone-menu"], parent: masthead });
        const mastheadNav = element("nav", { classes: ["primary-nav"], parent: menu });
        const restingLabel = element("a", {
          classes: ["ui-link"],
          attrs: { href: "/due" },
          states: ["link"],
          parent: mastheadNav,
        });
        const rest = effectiveCss(pages.style, restingLabel, options);
        if (width <= 900) {
          assert.equal(
            rest.get("color"),
            themeTokens(pages.style, theme).get("--navtext"),
            `${theme} ${width}: a Menu destination takes the navigation ink`,
          );
          assert.ok(
            contrast(rest.get("color") ?? "", themeTokens(pages.style, theme).get("--nav") ?? "") >= 4.5,
            `${theme} ${width}: a Menu destination on the navy bar`,
          );
          assert.equal(
            effectiveCss(pages.style, masthead, options).get("background-color"),
            themeTokens(pages.style, theme).get("--nav"),
            `${theme} ${width}: the phone bar is the navy surface`,
          );
        } else {
          assert.equal(
            rest.get("color"),
            themeTokens(pages.style, theme).get("--text"),
            `${theme} ${width}: a top-bar destination takes the body ink`,
          );
          assert.ok(
            contrast(rest.get("color") ?? "", themeTokens(pages.style, theme).get("--surface") ?? "") >= 4.5,
            `${theme} ${width}: a top-bar destination on the white surface`,
          );
        }
        // The desktop rail keeps the mockup's navigation text on its navy
        // surface, scoped to the inactive destinations only.
        const rail = element("aside", { classes: ["sidebar"], parent: element("div", { classes: ["layout"] }) });
        const railNav = element("nav", { classes: ["primary-nav"], parent: rail });
        const railLabel = element("a", { classes: ["ui-link"], attrs: { href: "/due" }, states: ["link"], parent: railNav });
        if (width > 900) {
          const railCss = effectiveCss(pages.style, railLabel, options);
          assert.equal(railCss.get("color"), themeTokens(pages.style, theme).get("--navtext"), `${theme} ${width}: a rail destination takes the navigation text`);
          assert.ok(contrast(railCss.get("color") ?? "", themeTokens(pages.style, theme).get("--nav") ?? "") >= 4.5, `${theme} ${width}: a rail destination on the navy rail`);
        }
        // The current page keeps its restrained current fill and on-nav label in
        // the Menu, the top bar and the rail, in unvisited and visited states.
        for (const parent of [mastheadNav, railNav]) {
          for (const states of [["link"], ["visited"]] as const) {
            const current = element("a", { classes: ["ui-link"], attrs: { href: "/due", "aria-current": "page" }, states: [...states], parent });
            const css = effectiveCss(pages.style, current, options);
            assert.equal(css.get("color"), themeTokens(pages.style, theme).get("--on-nav"), `${theme} ${width}: the current label`);
            assert.equal(css.get("background-color"), themeTokens(pages.style, theme).get("--nav-current"), `${theme} ${width}: the current fill`);
            assert.ok(contrast(css.get("color") ?? "", css.get("background-color") ?? "") >= 4.5, `${theme} ${width}: the current pair`);
          }
          const hover = element("a", { classes: ["ui-link"], attrs: { href: "/due" }, states: ["link", "hover"], parent });
          const hoverCss = effectiveCss(pages.style, hover, options);
          assert.equal(hoverCss.get("color"), themeTokens(pages.style, theme).get("--on-nav"), `${theme} ${width}: the hover label`);
          assert.ok(contrast(hoverCss.get("color") ?? "", hoverCss.get("background-color") ?? "") >= 4.5, `${theme} ${width}: the hover pair`);
        }
      }
    }
  });

  it("keeps the bar's Menu and New record readable with a visible focus ring", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const tokens = themeTokens(pages.style, theme);
        const masthead = element("header", {
          classes: ["masthead", "app-header"],
          parent: element("div", { classes: ["layout"] }),
        });
        const menuSummary = element("summary", {
          attrs: { "aria-label": "Menu" },
          states: ["focus-visible"],
          parent: element("details", { classes: ["phone-menu"], parent: masthead }),
        });
        const menuCss = effectiveCss(pages.style, menuSummary, options);
        if (width <= 900) {
          assert.ok(
            contrast(menuCss.get("color") ?? "", tokens.get("--nav") ?? "") >= 4.5,
            `${theme} ${width}: the Menu glyph on the navy bar`,
          );
          assert.match(menuCss.get("outline") ?? "", /^3px solid /, `${theme} ${width}: the Menu keeps a visible focus ring`);
          assert.ok(px(menuCss.get("outline-offset") ?? "") >= 2, `${theme} ${width}: the ring sits off the control`);
        }
        // New record carries its written label on the bar in both presentations.
        const newDetails = element("details", { classes: ["new-menu"], parent: masthead });
        const summary = element("summary", { states: ["focus-visible"], parent: newDetails });
        const css = effectiveCss(pages.style, summary, options);
        assert.ok(
          contrast(css.get("color") ?? "", width <= 900 ? tokens.get("--nav") ?? "" : tokens.get("--surface") ?? "") >= 4.5,
          `${theme} ${width}: the New record label on its own surface`,
        );
        assert.match(css.get("outline") ?? "", /^3px solid /, `${theme} ${width}: New record keeps a visible focus ring`);
        const hover = element("summary", { states: ["hover"], parent: newDetails });
        const hoverCss = effectiveCss(pages.style, hover, options);
        assert.ok(
          contrast(hoverCss.get("color") ?? "", hoverCss.get("background-color") ?? "") >= 4.5,
          `${theme} ${width}: the New record hover pair`,
        );
      }
    }
  });

  it("keeps adjacent navigation links apart and lets the groups wrap", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const shortcuts = element("nav", {
          classes: ["client-shortcuts"],
          attrs: { "aria-label": "Client shortcuts" },
          parent: element("details", { classes: ["phone-menu"], parent: shell() }),
        });
        const css = effectiveCss(pages.style, shortcuts, { width, theme });
        assert.match(css.get("display") ?? "", /flex/, `${theme} ${width}: the group lays its links out`);
        assert.match(css.get("flex-wrap") ?? "", /wrap/, `${theme} ${width}: the group wraps`);
        assert.ok(px(css.get("gap") ?? "") > 0, `${theme} ${width}: a token-sized gap`);
        // The plain Home/Cancel pairs on the create, edit and import pages take
        // the same token gap, and wrap their own line on a narrow phone.
        const pair = element("nav", { parent: shell() });
        const pairCss = effectiveCss(pages.style, pair, { width, theme });
        assert.match(pairCss.get("display") ?? "", /flex/, `${theme} ${width}: the pair lays out as a group`);
        assert.match(pairCss.get("flex-wrap") ?? "", /wrap/, `${theme} ${width}: the pair wraps`);
        assert.ok(px((pairCss.get("gap") ?? "").split(/\s+/)[0] ?? "") > 0, `${theme} ${width}: pair gap`);
      }
    }
  });
});

describe("grouped-form-style: selector specificity", () => {
  it("takes :not()'s specificity from its argument even when the argument never matches", () => {
    // A `:not()` that excludes an element still carries its argument's weight,
    // so an earlier `nav:not([class])` beats a later plain `nav` on a classless
    // navigation. A matcher that only counted the arguments it had matched
    // would make these equal in weight and hand the later rule the win.
    const style = "nav:not([class]){color:blue}nav{color:red}";
    const pair = element("nav", { parent: shell() });
    assert.equal(winningDeclarations(style, pair, 390, "light").get("color"), "blue");
    // The exclusion itself still applies: a classed navigation keeps `nav`.
    const shortcut = element("nav", { classes: ["client-shortcuts"], parent: shell() });
    assert.equal(winningDeclarations(style, shortcut, 390, "light").get("color"), "red");
  });
});

// ---------------------------------------------------------------------------
// Grouped forms: fieldsets, legends and labels
// ---------------------------------------------------------------------------

describe("grouped-form-style: grouped record forms shrink and stay bounded", () => {
  it("gives every rendered fieldset a zero minimum inline size and a token boundary", async () => {
    const pages = await served();
    const forms: [string, string][] = [
      ["the task edit form", formOf(pages.taskEdit).outer],
      ["the refused task form", formOf(pages.taskCorrection).outer],
      ["the transcript import form", formOf(pages.transcriptImport).outer],
    ];
    for (const [name, form] of forms) {
      const fieldsets = fieldsetsOf(form);
      assert.ok(fieldsets.length >= 1, `${name} renders at least one fieldset`);
      const host = element("form", { parent: shell() });
      for (const markup of fieldsets) {
        assert.match(markup, /<legend>/, `${name}: each fieldset opens with its legend`);
        const fieldset = element("fieldset", { parent: host });
        for (const theme of THEMES) {
          for (const width of WIDTHS) {
            const css = effectiveCss(pages.style, fieldset, { width, theme });
            assert.equal(css.get("min-inline-size"), "0", `${name} ${theme} ${width}: the group shrinks`);
            assert.equal(css.get("max-inline-size"), "100%", `${name} ${theme} ${width}: the group is bounded`);
            assert.equal(px(css.get("margin-left") ?? ""), 0, `${name} ${theme} ${width}: no inline margin`);
            assert.equal(px(css.get("margin-right") ?? ""), 0, `${name} ${theme} ${width}: no inline margin`);
            assert.equal(px(css.get("padding-left") ?? ""), 12, `${name} ${theme} ${width}: token padding`);
            assert.equal(px(css.get("margin-bottom") ?? ""), 16, `${name} ${theme} ${width}: token separation`);
            assert.equal(css.get("border-top-style"), "solid", `${name} ${theme} ${width}: a visible boundary`);
            const background = paintedBackground(pages.style, fieldset, { width, theme });
            assert.ok(
              contrast(css.get("border-top-color") ?? "", background) >= 3,
              `${name} ${theme} ${width}: the boundary contrasts with the page`,
            );
            // The legend heads its group in the shared type scale and wraps.
            const legend = element("legend", { parent: fieldset });
            const legendCss = effectiveCss(pages.style, legend, { width, theme });
            assert.equal(px(legendCss.get("font-size") ?? ""), 20, `${name} ${theme} ${width}: legend size`);
            assert.equal(Number(legendCss.get("font-weight")), 600, `${name} ${theme} ${width}: legend weight`);
            assert.equal(legendCss.get("max-inline-size"), "100%", `${name} ${theme} ${width}: legend bounded`);
            assert.equal(legendCss.get("overflow-wrap"), "anywhere", `${name} ${theme} ${width}: long legends wrap`);
            assert.ok(
              contrast(textColour(pages.style, legend, { width, theme }), background) >= 4.5,
              `${name} ${theme} ${width}: the legend contrasts with the page`,
            );
            // Labels stay block elements above their controls.
            const label = element("label", { parent: element("div", { parent: fieldset }) });
            assert.equal(effectiveCss(pages.style, label, { width, theme }).get("display"), "block", `${name}: block label`);
          }
        }
      }
    }
    // The client creation page's one Client details card keeps the shared fieldset
    // rule for a zero minimum inline size and a bounded width. Its group is the
    // approved icon-headed card rather than a banded section, so the boundary it
    // is read for is the card's own: the fieldset draws no padding or box, the
    // form carries the one pixel frame and the header legend carries the one
    // pixel divider beneath it, both in the divider token of each theme.
    const clientFields = fieldsetsOf(formOf(pages.clientCreate).outer);
    assert.equal(clientFields.length, 1, "GET /clients/new renders its one Client details card");
    assert.match(clientFields[0]!, /<legend[\s>]/, "GET /clients/new: the card opens with its legend");
    assert.ok(clientFields[0]!.includes("Client details"), "GET /clients/new: the card legend names Client details");
    const cardForm = element("form", { parent: shell(), attrs: { "data-form": "" } });
    const cardGroup = element("fieldset", { parent: cardForm, attrs: { "data-client-group": "" } });
    const cardLegend = element("legend", { parent: cardGroup, attrs: { "data-client-legend": "" } });
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const at = `GET /clients/new ${theme} ${width}`;
        const css = effectiveCss(pages.style, cardGroup, { width, theme });
        assert.equal(css.get("min-inline-size"), "0", `${at}: the card group shrinks`);
        assert.equal(css.get("max-inline-size"), "100%", `${at}: the card group is bounded`);
        assert.equal(px(css.get("margin-left") ?? ""), 0, `${at}: no inline margin`);
        assert.equal(px(css.get("margin-right") ?? ""), 0, `${at}: no inline margin`);
        assert.equal(px(css.get("padding-left") ?? ""), 0, `${at}: the card's own insets replace the group padding`);
        assert.equal(px(css.get("margin-bottom") ?? ""), 0, `${at}: the card is the whole block`);
        const divider = themeTokens(pages.style, theme).get("--divider") ?? "";
        assert.match(divider, /^#[0-9a-f]{6}$/i, `${at}: the divider token is a colour`);
        const frame = effectiveCss(pages.style, cardForm, { width, theme });
        assert.equal(frame.get("border-top-style"), "solid", `${at}: the card frame is a visible boundary`);
        assert.equal(px(frame.get("border-top-width") ?? ""), 1, `${at}: the card frame is one pixel`);
        assert.ok((frame.get("border-top-color") ?? "").includes(divider), `${at}: the card frame uses the divider token`);
        const legendCss = effectiveCss(pages.style, cardLegend, { width, theme });
        const header = legendCss.get("border-bottom") ?? "";
        assert.match(header, /^1px solid #/, `${at}: the header legend draws a one pixel solid divider`);
        assert.ok(header.includes(divider), `${at}: the header divider uses the divider token`);
        assert.equal(px(legendCss.get("font-size") ?? ""), 20, `${at}: legend size`);
        assert.equal(Number(legendCss.get("font-weight")), 600, `${at}: legend weight`);
        assert.equal(legendCss.get("max-inline-size"), "100%", `${at}: legend bounded`);
        assert.equal(legendCss.get("overflow-wrap"), "anywhere", `${at}: long legends wrap`);
        const background = paintedBackground(pages.style, cardGroup, { width, theme });
        assert.ok(contrast(background, divider) > 1, `${at}: the divider is visible on the card surface`);
        assert.ok(
          contrast(textColour(pages.style, cardLegend, { width, theme }), background) >= 4.5,
          `${at}: the legend contrasts with the card`,
        );
        const label = element("label", { parent: element("div", { parent: cardGroup }) });
        assert.equal(effectiveCss(pages.style, label, { width, theme }).get("display"), "block", `${at}: block label`);
      }
    }
    // The Edit engagement page is the same approved icon-headed card as Add
    // engagement rather than a banded group: its one fieldset draws no box or
    // padding, the form carries the one-pixel frame and the legend the header
    // divider, both in the divider token, and the footer ends the card.
    const engagementFields = fieldsetsOf(formOf(pages.engagementEdit).outer);
    assert.equal(engagementFields.length, 1, "GET /engagements/:id/edit renders its one Engagement details card");
    assert.ok(engagementFields[0]!.includes("Engagement details"), "the card legend names Engagement details");
    const engagementForm = element("form", { parent: shell(), attrs: { "data-form": "", "data-engagement-form": "" } });
    const engagementGroup = element("fieldset", { parent: engagementForm, attrs: { "data-engagement-group": "" } });
    const engagementLegend = element("legend", { parent: engagementGroup, attrs: { "data-engagement-legend": "" } });
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const at = `GET /engagements/:id/edit ${theme} ${width}`;
        const css = effectiveCss(pages.style, engagementGroup, { width, theme });
        assert.equal(css.get("min-inline-size"), "0", `${at}: the card group shrinks`);
        assert.equal(css.get("max-inline-size"), "100%", `${at}: the card group is bounded`);
        assert.equal(px(css.get("margin-left") ?? ""), 0, `${at}: no inline margin`);
        assert.equal(px(css.get("margin-right") ?? ""), 0, `${at}: no inline margin`);
        assert.equal(px(css.get("padding-left") ?? ""), 0, `${at}: the card's own insets replace the group padding`);
        assert.equal(px(css.get("margin-bottom") ?? ""), 0, `${at}: the card is the whole block`);
        const divider = themeTokens(pages.style, theme).get("--divider") ?? "";
        assert.match(divider, /^#[0-9a-f]{6}$/i, `${at}: the divider token is a colour`);
        const frame = effectiveCss(pages.style, engagementForm, { width, theme });
        assert.equal(frame.get("border-top-style"), "solid", `${at}: the card frame is a visible boundary`);
        assert.equal(px(frame.get("border-top-width") ?? ""), 1, `${at}: the card frame is one pixel`);
        assert.ok((frame.get("border-top-color") ?? "").includes(divider), `${at}: the card frame uses the divider token`);
        const legendCss = effectiveCss(pages.style, engagementLegend, { width, theme });
        const header = legendCss.get("border-bottom") ?? "";
        assert.match(header, /^1px solid #/, `${at}: the header legend draws a one pixel solid divider`);
        assert.ok(header.includes(divider), `${at}: the header divider uses the divider token`);
        assert.equal(px(legendCss.get("font-size") ?? ""), 20, `${at}: legend size`);
        assert.equal(Number(legendCss.get("font-weight")), 600, `${at}: legend weight`);
        assert.equal(legendCss.get("max-inline-size"), "100%", `${at}: legend bounded`);
        assert.equal(legendCss.get("overflow-wrap"), "anywhere", `${at}: long legends wrap`);
        const background = paintedBackground(pages.style, engagementGroup, { width, theme });
        assert.ok(contrast(background, divider) > 1, `${at}: the divider is visible on the card surface`);
        assert.ok(
          contrast(textColour(pages.style, engagementLegend, { width, theme }), background) >= 4.5,
          `${at}: the legend contrasts with the card`,
        );
        const label = element("label", { parent: element("div", { parent: engagementGroup }) });
        assert.equal(effectiveCss(pages.style, label, { width, theme }).get("display"), "block", `${at}: block label`);
        // The card footer is the shared right-aligned, divided action row, which
        // the served engagement edit page actually emits.
        const footer = formOf(pages.engagementEdit).page.elements.find((node) =>
          node.attrs.some((entry) => entry.name === "class" && entry.value.split(/\s+/).includes("form-buttons")),
        );
        assert.ok(footer !== undefined, `${at}: the card ends on its action footer`);
        const footerCss = effectiveCss(pages.style, element("div", { classes: ["form-buttons"], parent: engagementForm }), { width, theme });
        assert.equal(footerCss.get("justify-content"), "flex-end", `${at}: the footer actions are right aligned`);
        assert.match(footerCss.get("border-top") ?? "", /^1px solid #/, `${at}: the footer is divided from the card body`);
      }
    }
    // The edit and correction pages keep the whole 200-character project name.
    for (const html of [pages.taskEdit, pages.taskCorrection]) {
      assert.ok(html.includes(escapeHtml(LONG_PROJECT_NAME)), "the project option keeps all 200 characters");
    }
  });

  it("stacks the Edit engagement card at a phone width and keeps its correction text readable", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of [390, 1366] as const) {
        await browserFixture.withPage({ html: pages.engagementEdit }, { width, theme }, async (view) => {
          const at = `Edit engagement ${theme} ${width}`;
          const card = view.locator("[data-engagement-group]").first();
          const box = await renderedBox(card, `${at} card`);
          assert.ok(box.width <= width, `${at}: the card stays inside the viewport`);
          const cardForm = view.locator("form[data-form]").first();
          const cardBox = await renderedBox(cardForm, `${at} card form`);
          assert.ok(cardBox.width <= 744, `${at}: the card form is bounded to the reference width`);
          assert.ok(cardBox.right <= width + 0.5, `${at}: the card form stays inside the viewport`);
          const fields = view.locator("[data-engagement-fields]").first();
          const fieldsCss = await computedStyle(fields, ["display", "grid-template-columns"]);
          assert.equal(fieldsCss["display"], "grid", `${at}: the controls are laid out as a grid`);
          const columns = fieldsCss["grid-template-columns"]!.trim().split(/\s+/).map((part) =>
            computedPixel(part, `${at} field track`),
          );
          assert.equal(
            columns.length,
            width === 390 ? 1 : 2,
            `${at}: the controls stack at the phone width and pair at the laptop width`,
          );
          const note = view.locator("[data-engagement-rate-help]").first();
          assert.equal(await note.isVisible(), true, `${at}: the rate explanation is visible`);
          const noteText = (await note.innerText()).replace(/\s+/g, " ").trim();
          assert.ok(noteText.length > 0, `${at}: the rate explanation has readable text`);
          const historical = view.locator("[data-engagement-rate-note]").first();
          assert.ok(
            (await historical.innerText()).includes("Changes to the rate apply only to new entries."),
            `${at}: the historical-price note is visible`,
          );
          const cancel = view.locator("main .form-buttons a").filter({ hasText: "Cancel" }).first();
          assert.equal(await cancel.isVisible(), true, `${at}: Cancel is visible`);
          const save = view.locator("main .form-buttons button[type=submit]").first();
          assert.equal(await save.innerText(), "Save engagement", `${at}: the primary action reads Save engagement`);
          assert.equal(await save.isVisible(), true, `${at}: Save engagement is visible`);
        });
      }
    }
  });

  it("keeps the refusal's alert before the controls, with each error linked to its control", async () => {
    const pages = await served();
    const form = formOf(pages.taskCorrection);
    const alert = pages.taskCorrection.indexOf('role="alert"');
    const firstFieldset = pages.taskCorrection.indexOf("<fieldset>");
    assert.ok(alert >= 0, "the correction page carries one alert");
    assert.ok(alert < firstFieldset, "the alert precedes the grouped controls");
    assert.notEqual(form.alert, "", "the reader finds the alert's own words");
    // Every invalid control's `aria-describedby` resolves to its own message,
    // and that same message stands in the form's summary.
    const invalid = form.controls.filter((control) => control.invalid && control.describedBy.length > 0);
    assert.ok(invalid.length >= 1, "at least one control is marked invalid and linked to its message");
    for (const control of invalid) {
      assert.equal(control.describedBy.length, control.messages.length, `${control.name} names each message once`);
      for (const message of control.messages) {
        assert.ok(message.trim().length > 0, `the message of ${control.name} has visible text`);
      }
      assert.ok(form.alertItems.includes(control.messages[0] ?? ""), `${control.name}'s message is in the summary`);
    }
    for (const theme of THEMES) {
      const background = paintedBackground(pages.style, element("main", { parent: element("body") }), {
        width: 390,
        theme,
      });
      const alertStyle = element("div", { attrs: { role: "alert" }, parent: shell() });
      const css = effectiveCss(pages.style, alertStyle, { width: 390, theme });
      assert.ok(contrast(textColour(pages.style, alertStyle, { width: 390, theme }), background) >= 4.5, `${theme}: the alert text is readable`);
    }
  });
});

// ---------------------------------------------------------------------------
// The hierarchy surfaces: emitted HTML and applicable CSS
// ---------------------------------------------------------------------------

/**
 * The hierarchy presentation surfaces the request names: the Clients index and
 * the three hierarchy details. Each is read from its own served HTML and
 * measured against the stylesheet the same page emits, so the sheet the reader
 * gets is the sheet the test reads.
 */
describe("grouped-form-style: hierarchy surfaces at both widths and themes", () => {
  it("lays out the Clients index and the three details in every width/theme case", async () => {
    const pages = await served();
    const surfaces: readonly [string, string][] = [
      ["GET /clients", pages.clientsList],
      ["GET /clients/:id", pages.clientDetail],
      ["GET /engagements/:id", pages.engagementDetail],
      ["GET /projects/:id", pages.projectDetail],
    ];
    // Every hierarchy surface is measured in Chromium from its emitted document,
    // at both widths and themes, so the claims below are about what the reader
    // actually gets: the layout the browser builds from the sheet the same page
    // emits, not a detached declaration.
    for (const [name, html] of surfaces) {
      for (const theme of ["light", "dark"] as const) {
        for (const width of [390, 1366] as const) {
          await browserFixture.withPage({ html }, { width, theme }, async (view) => {
            const at = `${name} ${theme} ${width}`;
            // One shrinkable content column and no page-level horizontal
            // scroller: every hierarchy surface stacks inside the content column
            // instead of pushing a sideways scrollbar onto the reader.
            const contentColumn = view.locator(".content").first();
            const contentCss = await computedStyle(contentColumn, ["min-width", "overflow-wrap", "width"]);
            assert.equal(computedPixel(contentCss["min-width"]!, `${at} content min-width`), 0,
              `${at}: the content column shrinks`);
            const main = view.locator("main").first();
            const mainCss = await computedStyle(main, ["max-width", "min-width", "overflow-wrap"]);
            assert.equal(mainCss["max-width"], "none", `${at}: main is unbounded`);
            assert.equal(computedPixel(mainCss["min-width"]!, `${at} main min-width`), 0, `${at}: main shrinks`);
            assert.equal(mainCss["overflow-wrap"], "anywhere", `${at}: page text wraps`);
            const mainBox = await renderedBox(main, `${at} main`);
            const viewport = view.viewportSize();
            assert.ok(viewport !== null, `${at}: the viewport is measured`);
            assert.ok(mainBox.right <= viewport!.width + 0.5, `${at}: main stays inside the viewport`);
            if (name === "GET /clients") {
              // The Clients index is a list surface: the served directory row and
              // its anchor are measured as they render, not against a grid the
              // page does not emit.
              const row = view.locator('[data-client-directory] li[data-row]').first();
              assert.equal(await row.count(), 1, `${at}: the directory draws its served row`);
              const rowCss = await computedStyle(row, ["min-width", "overflow-wrap"]);
              assert.equal(computedPixel(rowCss["min-width"]!, `${at} row min-width`), 0, `${at}: rows shrink`);
              const rowBox = await renderedBox(row, `${at} directory row`);
              assert.ok(rowBox.right <= mainBox.right + 0.5, `${at}: the row fits the main column`);
              const rowAnchor = row.locator("a").first();
              assert.equal(await rowAnchor.count(), 1, `${at}: the row names one anchor`);
              const anchorCss = await computedStyle(rowAnchor, ["overflow-wrap"]);
              assert.equal(anchorCss["overflow-wrap"], "anywhere", `${at}: rows wrap`);
              assert.equal(await rowAnchor.getAttribute("href"), "/clients/client-1", `${at}: the row opens its client`);
              assert.equal((await rowAnchor.innerText()).trim(), "Acme", `${at}: the row names its client`);
              assert.equal(
                await view.locator("main").first().locator('a[href="/clients/new"]').count(),
                1,
                `${at}: the list carries its one Add client`,
              );
              return;
            }
            if (name !== "GET /clients/:id") {
              // The engagement and project details are read as the records they
              // serve: their ordered panels, their complete stored names, their
              // scoped rows and their one labelled Edit destination. Their panel
              // arrangement is measured on those served panels themselves — the
              // grid's used tracks and the rectangles and computed grid longhands
              // of the panels — so no grid class or track text is pinned here.
              const record = readRecord(html);
              assert.ok(record.title().length > 0, `${at}: the page names its record`);
              assert.ok(record.sectionTitles().length >= 2, `${at}: the page shows its panels`);
              assert.equal(record.sectionTitles().at(-1), "Record management", `${at}: management closes the page`);
              const edit = record.edit();
              assert.match(edit.label, /^Edit /, `${at}: the header edit names what it edits`);
              // The header's own controls are read in their order, with the
              // labelled Edit named once, and the full edit destination is
              // checked as an actual anchor: inside the edit disclosure when the
              // header opens one, otherwise as the header's direct Edit anchor.
              const headerActions = record.summaryActions();
              assert.ok(headerActions.length >= 1, `${at}: the header offers its actions`);
              assert.deepEqual(
                headerActions.at(-1),
                { label: edit.label, href: edit.href },
                `${at}: the header's last action is the labelled Edit`,
              );
              assert.equal(
                headerActions.filter((action) => action.label === edit.label).length,
                1,
                `${at}: one labelled header Edit action`,
              );
              if (name === "GET /engagements/:id") {
                // The engagement header offers Start timer then Edit engagement.
                assert.deepEqual(
                  headerActions.map((action) => action.label),
                  ["Start timer", "Edit engagement"],
                  `${at}: the header actions read in order`,
                );
                // The Details card carries its inline terms form: the optional
                // rate beside the rounding rule, the explanation inset naming
                // the applicable price and the historical note beside the one
                // Save changes action, laid out inside the Details panel.
                const detailsPanel = view.locator('section[data-record-panel="Details"]').first();
                assert.equal(
                  (await detailsPanel.innerText()).includes("Grow recurring revenue"),
                  true,
                  `${at}: Details displays the recorded objectives`,
                );
                const termsForm = detailsPanel.locator("form[data-engagement-terms]");
                assert.equal(await termsForm.count(), 1, `${at}: Details carries one terms form`);
                const pair = termsForm.locator("[data-rate-fields]");
                const rate = pair.locator('input[name="hourlyRate"]');
                const rule = pair.locator('select[name="roundingRule"]');
                assert.equal(await rate.count(), 1, `${at}: the terms form offers one rate control`);
                assert.equal(await rule.count(), 1, `${at}: the terms form offers one rounding rule control`);
                assert.equal(await rate.isVisible(), true, `${at}: the rate control is visible`);
                assert.equal(await rule.isVisible(), true, `${at}: the rounding rule is visible`);
                assert.equal(
                  await rate.evaluate((element) => {
                    const input = element as HTMLInputElement;
                    return input.labels !== null && input.labels.length === 1;
                  }),
                  true,
                  `${at}: the rate control is labelled`,
                );
                assert.equal(
                  await rate.getAttribute("aria-disabled"),
                  null,
                  `${at}: the rate control stays editable`,
                );
                const help = termsForm.locator("[data-engagement-rate-help]");
                assert.equal(await help.count(), 1, `${at}: the terms form explains the price in effect`);
                assert.equal(await help.isVisible(), true, `${at}: the explanation is visible`);
                const helpText = (await help.innerText()).replace(/\s+/g, " ").trim();
                assert.ok(
                  helpText.includes("Enter 0 for $0.00."),
                  `${at}: the explanation states the zero guidance (${helpText})`,
                );
                const rateBox = await renderedBox(rate, `${at} rate control`);
                const ruleBox = await renderedBox(rule, `${at} rounding rule`);
                const helpBox = await renderedBox(help, `${at} rate explanation`);
                const formBox = await renderedBox(termsForm, `${at} terms form`);
                const panelBox = await renderedBox(detailsPanel, `${at} Details panel`);
                // The billing editor sits inside the Details card's content
                // boundaries: its own edges are read from the card's border box
                // and the border widths the browser actually applies, so a bare
                // one-pixel frame never counts as an inset.
                const panelBorders = await computedStyle(detailsPanel, [
                  "border-left-width",
                  "border-right-width",
                  "border-bottom-width",
                ]);
                const panelInnerLeft = panelBox.left + computedPixel(panelBorders["border-left-width"]!, `${at} panel border-left`);
                const panelInnerRight = panelBox.right - computedPixel(panelBorders["border-right-width"]!, `${at} panel border-right`);
                const panelInnerBottom = panelBox.bottom - computedPixel(panelBorders["border-bottom-width"]!, `${at} panel border-bottom`);
                const assertInset = (box: { readonly left: number; readonly right: number }, what: string): void => {
                  assert.ok(box.left >= panelInnerLeft + LAYOUT_EPSILON, `${at}: ${what} is inset from the card's left edge (${box.left} vs ${panelInnerLeft})`);
                  assert.ok(box.right <= panelInnerRight - LAYOUT_EPSILON, `${at}: ${what} is inset from the card's right edge (${box.right} vs ${panelInnerRight})`);
                };
                if (width === 1366) {
                  assert.ok(
                    Math.abs(rateBox.top - ruleBox.top) <= 1.5,
                    `${at}: the rate and rule sit as one pair (${rateBox.top}, ${ruleBox.top})`,
                  );
                  assert.ok(
                    rateBox.right <= ruleBox.left + 0.5 || ruleBox.right <= rateBox.left + 0.5,
                    `${at}: the pair stays side by side`,
                  );
                } else {
                  assert.ok(ruleBox.top >= rateBox.bottom - 1, `${at}: the pair stacks on a phone`);
                }
                assert.ok(
                  rateBox.left >= formBox.left - 0.5 && ruleBox.right <= formBox.right + 0.5,
                  `${at}: both controls stay inside the terms form`,
                );
                assert.ok(
                  helpBox.left >= formBox.left - 0.5 && helpBox.right <= formBox.right + 0.5,
                  `${at}: the explanation stays inside its inset`,
                );
                assert.ok(helpBox.top >= Math.max(rateBox.bottom, ruleBox.bottom) - 1,
                  `${at}: the explanation follows the field pair`);
                assert.ok(helpBox.right <= panelBox.right + 0.5, `${at}: the explanation fits the Details panel`);
                // Every leaf of the billing editor keeps a visible clearance from
                // both card sides: the field pair with each control's own label
                // and the explanation.
                const rateLabelBox = await associatedLabelBox(rate, `${at} rate label`);
                const ruleLabelBox = await associatedLabelBox(rule, `${at} rounding rule label`);
                const fieldsBox = await renderedBox(pair, `${at} rate fields`);
                assertInset(fieldsBox, "the rate fields");
                assertInset(rateLabelBox, "the rate label");
                assertInset(rateBox, "the rate control");
                assertInset(ruleLabelBox, "the rounding rule label");
                assertInset(ruleBox, "the rounding rule control");
                assertInset(helpBox, "the rate explanation");
                const historical = termsForm.locator("[data-rate-note]");
                assert.equal(await historical.count(), 1, `${at}: one historical note row closes the form`);
                assert.equal(
                  (await historical.innerText()).includes("Existing entries keep their rate."),
                  true,
                  `${at}: the historical note is shown`,
                );
                const noteBox = await renderedBox(historical, `${at} rate note`);
                const historicalTextBox = await renderedBox(historical.locator("p").first(), `${at} historical text`);
                assertInset(noteBox, "the rate note row");
                assertInset(historicalTextBox, "the historical-rate text");
                const save = historical.getByRole("button", { name: "Save changes" });
                assert.equal(await save.count(), 1, `${at}: the row offers Save changes`);
                assert.equal(await save.isVisible(), true, `${at}: Save changes is visible`);
                const historicalBox = await renderedBox(historical, `${at} historical row`);
                assert.ok(historicalBox.top >= helpBox.bottom - 1, `${at}: the historical row follows the explanation`);
                assert.ok(historicalBox.right <= formBox.right + 0.5, `${at}: the row stays inside the form`);
                const saveBox = await renderedBox(save, `${at} Save changes`);
                assert.ok(saveBox.right <= formBox.right + 0.5, `${at}: Save changes stays inside the form`);
                assertInset(saveBox, "the Save changes button");
                assert.ok(
                  saveBox.bottom <= panelInnerBottom - LAYOUT_EPSILON,
                  `${at}: Save changes keeps a visible clearance beneath it (${saveBox.bottom} vs ${panelInnerBottom})`,
                );
                // The Edit engagement disclosure opens its own dialog carrying
                // the saved field pair and its own explanation, laid out inside
                // the popover at the same desktop and phone widths.
                await view.getByRole("button", { name: "Edit engagement" }).click();
                const dialog = view.locator("[data-edit-dialog]");
                await dialog.waitFor({ state: "visible" });
                assert.equal(await dialog.count(), 1, `${at}: the disclosure opens one dialog`);
                const editRate = dialog.locator('input[name="hourlyRate"]');
                const editRule = dialog.locator('select[name="roundingRule"]');
                assert.equal(await editRate.count(), 1, `${at}: the dialog offers one rate control`);
                assert.equal(await editRule.count(), 1, `${at}: the dialog offers one rounding rule control`);
                assert.equal(await editRate.isVisible(), true, `${at}: the dialog rate is visible`);
                assert.equal(await editRule.isVisible(), true, `${at}: the dialog rule is visible`);
                const savedRate = /id="edit-field-hourlyRate"[^>]*value="([^"]*)"/.exec(html)?.[1] ?? "";
                if (savedRate !== "") {
                  assert.match(savedRate, /^\d+\.\d{2}$/, `${at}: the dialog prints the saved rate to two places`);
                }
                assert.equal(await editRate.inputValue(), savedRate, `${at}: the dialog shows the saved rate it printed`);
                const editHelp = dialog.locator("[data-engagement-rate-help]");
                assert.equal(await editHelp.count(), 1, `${at}: the dialog explains the price in effect`);
                assert.equal(await editHelp.isVisible(), true, `${at}: the dialog explanation is visible`);
                assert.ok(
                  (await editHelp.innerText()).includes("Enter 0 for $0.00."),
                  `${at}: the dialog explanation states the zero guidance`,
                );
                const editRateBox = await renderedBox(editRate, `${at} dialog rate`);
                const editRuleBox = await renderedBox(editRule, `${at} dialog rule`);
                const editHelpBox = await renderedBox(editHelp, `${at} dialog explanation`);
                const dialogBox = await renderedBox(dialog, `${at} dialog`);
                if (width === 1366) {
                  assert.ok(Math.abs(editRateBox.top - editRuleBox.top) <= 1.5, `${at}: the dialog pair sits on one row`);
                  assert.ok(
                    editRateBox.right <= editRuleBox.left + 0.5 || editRuleBox.right <= editRateBox.left + 0.5,
                    `${at}: the dialog pair stays side by side`,
                  );
                } else {
                  assert.ok(editRuleBox.top >= editRateBox.bottom - 1, `${at}: the dialog pair stacks on a phone`);
                }
                assert.ok(
                  editRateBox.left >= dialogBox.left - 0.5 && editRuleBox.right <= dialogBox.right + 0.5,
                  `${at}: both dialog controls stay inside the dialog`,
                );
                assert.ok(
                  editHelpBox.top >= Math.max(editRateBox.bottom, editRuleBox.bottom) - 1,
                  `${at}: the dialog explanation follows the field pair`,
                );
                assert.ok(editHelpBox.left >= dialogBox.left - 0.5 && editHelpBox.right <= dialogBox.right + 0.5, `${at}: the dialog explanation stays inside the dialog`);
                await dialog.getByRole("button", { name: "Cancel" }).click();
                assert.equal(await dialog.isVisible(), false, `${at}: Cancel dismisses the dialog`);
              } else if (name === "GET /projects/:id") {
                // The project header offers Start timer then Edit project, and
                // that Edit still carries the project's own edit destination.
                assert.deepEqual(
                  headerActions.map((action) => action.label),
                  ["Start timer", "Edit project"],
                  `${at}: the header actions read in order`,
                );
                assert.ok(
                  headerActions.at(-1)?.href.includes("/projects/"),
                  `${at}: the project's Edit keeps its own destination`,
                );
              }
              const documentPage = new Page(html);
              const disclosureId = attrOf(
                documentPage
                  .withAttr("data-edit-href")
                  .find((node) => attrOf(node, "data-edit-href") === edit.href),
                "popovertarget",
              );
              if (disclosureId !== "") {
                const dialog = documentPage.byId(disclosureId);
                assert.ok(dialog !== undefined, `${at}: the edit disclosure opens a dialog`);
                const fullEditAnchors = documentPage.links(dialog).filter((anchor) => anchor.href === edit.href);
                assert.equal(
                  fullEditAnchors.length,
                  1,
                  `${at}: one anchor to the full edit form inside the edit disclosure`,
                );
                assert.ok(
                  visibleText(fullEditAnchors[0]).trim().length > 0,
                  `${at}: the disclosure's edit anchor is labelled`,
                );
              } else {
                assert.equal(
                  record.linksTo(edit.href).filter((anchor) => anchor.label === edit.label).length,
                  1,
                  `${at}: one labelled Edit destination`,
                );
              }
              for (const section of record.sections()) {
                assert.ok(section.title.length > 0, `${at}: every panel names itself`);
              }
              const panels = record.sections();
              const grid = view.locator("main .detail-grid").first();
              assert.equal(await grid.count(), 1, `${at}: the sections sit in one grid`);
              const gridCss = await computedStyle(grid, ["display", "grid-template-columns", "gap"]);
              assert.equal(gridCss["display"], "grid", `${at}: the sections are a grid`);
              const gridBox = await renderedBox(grid, `${at} grid`);
              // The panels' own container is width-dependent: one used track on a
              // phone, two paired equal tracks with the 24 px gap on a laptop.
              const tracks = gridCss["grid-template-columns"]!.trim().split(/\s+/).map((part) =>
                computedPixel(part, `${at} grid track`),
              );
              assert.equal(
                tracks.length,
                width === 390 ? 1 : 2,
                `${at}: the panels fill ${width === 390 ? "one stacked track" : "two paired tracks"}`,
              );
              if (width === 1366) {
                // The laptop width pairs two equal, shrinkable columns rather
                // than a wide content column and a narrow sidebar.
                assert.ok(
                  Math.abs(tracks[0]! - tracks[1]!) <= 0.5,
                  `${at}: two equal columns (${tracks.join(", ")})`,
                );
                assert.ok(tracks.every((track) => track > 0), `${at}: both columns are laid out`);
                assert.ok(tracks[0]! + tracks[1]! < gridBox.width, `${at}: the gap separates the columns`);
                assert.ok(Math.abs(gridBox.width - tracks[0]! - tracks[1]!) >= 23.5, `${at}: the 24 px gap is used`);
                assert.ok(Math.abs(gridBox.width - tracks[0]! - tracks[1]!) <= 24.5, `${at}: the 24 px gap`);
                assert.equal(computedPixel(gridCss["gap"]!.split(/\s+/)[0]!, `${at} gap`), 24, `${at}: the 24 px gap`);
              }
              // Each panel keeps a shrinkable, wrapping track, so a long stored
              // name wraps rather than overflowing; at the laptop width the
              // management panel closes the page across every column, and on the
              // phone nothing declares a placement, so document order stacks them.
              for (const panel of panels) {
                const element = view.locator(`section[data-record-panel="${panel.title}"]`).first();
                assert.equal(await element.count(), 1, `${at}: the ${panel.title} panel is drawn once`);
                const panelCss = await computedStyle(element, ["min-width", "overflow-wrap"]);
                assert.equal(computedPixel(panelCss["min-width"]!, `${at} ${panel.title} min-width`), 0,
                  `${at}: ${panel.title} shrinks`);
                assert.equal(panelCss["overflow-wrap"], "anywhere", `${at}: ${panel.title} wraps`);
                const panelBox = await renderedBox(element, `${at} ${panel.title}`);
                assert.ok(panelBox.right <= gridBox.right + 0.5, `${at}: ${panel.title} stays inside the grid`);
              }
              const management = view.locator('section[data-record-panel="Record management"]').first();
              const managementCss = await computedStyle(management, ["grid-column-start", "grid-column-end", "grid-row-start"]);
              if (width === 1366) {
                const managementBox = await renderedBox(management, `${at} management`);
                assert.equal(managementCss["grid-column-start"], "1", `${at}: management starts at the first column`);
                assert.equal(managementCss["grid-column-end"], "-1", `${at}: management spans every column`);
                assert.ok(Math.abs(managementBox.width - gridBox.width) <= 0.5,
                  `${at}: management spans the grid's full width`);
              } else {
                assert.equal(
                  managementCss["grid-row-start"] === undefined || managementCss["grid-row-start"] === "auto"
                    ? "auto"
                    : managementCss["grid-row-start"],
                  "auto",
                  `${at}: no panel takes an explicit row, so they stack in document order`,
                );
              }
              const firstRow = view.locator("[data-row-content]").first();
              assert.equal(await firstRow.count(), 1, `${at}: the record serves rows`);
              const rowCss = await computedStyle(firstRow, ["overflow-wrap", "min-width"]);
              assert.equal(rowCss["overflow-wrap"], "anywhere", `${at}: rows wrap`);
              assert.equal(computedPixel(rowCss["min-width"]!, `${at} row min-width`), 0, `${at}: rows shrink`);
              const firstRowBox = await renderedBox(firstRow, `${at} first row`);
              assert.ok(firstRowBox.right <= gridBox.right + 0.5, `${at}: the first row stays inside the grid`);
              return;
            }
            // The client detail is read through the page's own readers, at every
            // width and theme, as the sequence a person meets and as the contents
            // each labelled jump lands on.
            const clientPage = new ClientPage(html);
            assert.deepEqual(
              clientPage.sections.map((one) => one.title),
              ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
              `${at}: the panels follow the document order`,
            );
            const inFlow = clientPage.page.elements.filter((one) => {
              if (one.tag !== "section") return false;
              const inGrid = one.ancestors.some((ancestor) => attrOf(ancestor, "class").includes("client-grid"));
              return inGrid && !attrOf(one, "class").includes("client-management");
            });
            assert.equal(inFlow.length, 6, `${at}: the flow holds its in-flow cards and its two stacks`);
            // The two Work cards and the Meetings and Decisions cards are the
            // top-level cards inside those stacks: the nested open categories
            // sit inside the Work items card and are never top-level cards.
            const workStack = clientPage.page.byId("work");
            const meetingsStack = clientPage.page.byId("meetings");
            assert.ok(workStack !== undefined, `${at}: the Work stack carries its #work destination`);
            assert.ok(meetingsStack !== undefined, `${at}: the Meetings stack carries its #meetings destination`);
            assert.deepEqual(
              clientPage.page
                .descendants(workStack)
                .filter((one) => one.tag === "section" && attrOf(one, "data-work-group") !== "")
                .map((one) => attrOf(one, "data-work-group")),
              ["current-tasks", "work-items"],
              `${at}: the Work stack holds Current tasks then Work items`,
            );
            assert.deepEqual(
              clientPage.page
                .descendants(meetingsStack)
                .filter((one) => one.tag === "section" && (attrOf(one, "data-panel") !== "" || attrOf(one, "data-work-group") !== ""))
                .map((one) => attrOf(one, "data-panel") || attrOf(one, "data-work-group")),
              ["meetings", "decisions"],
              `${at}: the Meetings stack holds Meetings then its closing Decisions card`,
            );
            const topLevelCards = clientPage.sections.filter((one) => !one.nested);
            assert.deepEqual(
              topLevelCards.map((one) => one.title),
              ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
              `${at}: the page's top-level cards are counted separately from the nested category sections`,
            );
            // The Profile card's leading Hourly rate row and its native
            // disclosure editor: the row is always drawn, closed at first, and
            // its own form stays inside the Profile panel and inside the card.
            const profileSection = view.locator('section[data-panel="profile"]').first();
            assert.equal(await profileSection.count(), 1, `${at}: the Profile card is drawn once`);
            const rateRow = profileSection.locator("[data-profile-rate]");
            assert.equal(await rateRow.count(), 1, `${at}: the Profile card leads with one rate row`);
            assert.equal(await rateRow.locator("summary").count(), 1, `${at}: the rate row is a native disclosure`);
            assert.equal(await rateRow.getByText("Edit rate", { exact: true }).count(), 1,
              `${at}: the closed disclosure offers Edit rate`);
            const rateForm = rateRow.locator("[data-rate-form]");
            assert.equal(await rateForm.count(), 1, `${at}: the rate row owns one editor form`);
            assert.equal(await rateForm.isVisible(), false, `${at}: the editor starts closed`);
            const rateSummary = rateRow.locator("summary").first();
            await rateSummary.click();
            assert.equal(await rateForm.isVisible(), true, `${at}: opening the disclosure shows the editor`);
            assert.equal(await rateRow.locator(".edit-cancel").isVisible(), true,
              `${at}: the open disclosure switches the action to Cancel`);
            const rateInput = rateForm.locator('input[name="hourlyRate"]');
            assert.equal(await rateInput.count(), 1, `${at}: the editor offers one rate control`);
            assert.equal(await rateInput.getAttribute("inputmode"), "decimal");
            const saveButton = rateForm.getByRole("button", { name: "Save rate" });
            assert.equal(await saveButton.count(), 1, `${at}: the editor offers Save rate`);
            // The form and its action stay inside the Profile panel and inside
            // the card: the editor uses the available width at this width.
            const profileBox = await renderedBox(profileSection, `${at} Profile card`);
            const formBox = await renderedBox(rateForm, `${at} rate form`);
            assert.ok(formBox.left >= profileBox.left - 0.5 && formBox.right <= profileBox.right + 0.5,
              `${at}: the rate form stays inside the Profile card`);
            assert.ok(formBox.width <= profileBox.width + 0.5, `${at}: the rate form fits the card width`);
            const inputBox = await renderedBox(rateInput, `${at} rate input`);
            const saveBox = await renderedBox(saveButton, `${at} Save rate`);
            assert.ok(inputBox.right <= saveBox.left + 0.5, `${at}: Save rate sits beside the amount input`);
            assert.ok(saveBox.right <= formBox.right + 0.5, `${at}: Save rate stays inside its form`);
            // Closing the disclosure is the Cancel: no request is sent.
            const requests: string[] = [];
            view.on("request", (request) => {
              if (request.method() === "POST") requests.push(request.url());
            });
            await rateSummary.click();
            assert.equal(await rateForm.isVisible(), false, `${at}: closing the disclosure hides the editor`);
            assert.deepEqual(requests, [], `${at}: closing the disclosure sends no request`);
            assert.equal(
              clientPage.page.elements.filter((one) => attrOf(one, "class").includes("client-management")).length,
              1,
              `${at}: one management panel closes the page`,
            );
            // The composition itself is one column on a phone: a single used
            // track and each in-flow panel at the full width, stacked in order.
            // At the laptop width the same five in-flow panels sit in two paired
            // stacks, and management is outside the flow at full width.
            const grid = view.locator("main .client-grid");
            assert.equal(await grid.count(), 1, `${at}: one client composition container`);
            const gridCss = await computedStyle(grid, ["display", "grid-template-columns", "gap"]);
            const gridBox = await renderedBox(grid, `${at} client grid`);
            const inFlowSections = clientPage.sections.filter((one) =>
              inFlow.some((element) => element === one.element),
            );
            if (width === 390) {
              const columns = gridCss["grid-template-columns"] ?? "";
              assert.equal(gridCss["display"], "grid", `${at}: the phone composition is one grid`);
              const tracks = columns.trim().split(/\s+/).map((part) => computedPixel(part, `${at} client grid track`));
              assert.equal(tracks.length, 1, `${at}: the client grid uses one phone track (${columns})`);
              let previousBottom = -Infinity;
              for (const section of inFlowSections) {
                const element = grid.locator(`section:has(h2:text-is("${section.title}"))`).first();
                assert.equal(await element.count(), 1, `${at}: the ${section.title} panel is drawn once`);
                const panelCss = await computedStyle(element, ["min-width", "overflow-wrap", "float", "width"]);
                assert.equal(computedPixel(panelCss["min-width"]!, `${at} ${section.title} min-width`), 0,
                  `${at}: ${section.title} shrinks`);
                assert.equal(panelCss["overflow-wrap"], "anywhere", `${at}: ${section.title} wraps`);
                assert.equal(panelCss["float"], "none", `${at}: ${section.title} stacks in document order`);
                assert.doesNotMatch(panelCss["width"] ?? "", /calc\(\s*50%/, `${at}: ${section.title} takes the whole column`);
                const box = await renderedBox(element, `${at} ${section.title}`);
                assert.ok(box.top >= previousBottom - 0.5, `${at}: ${section.title} stacks below the previous panel`);
                assert.ok(Math.abs(box.width - gridBox.width) <= 0.5, `${at}: ${section.title} fills the column`);
                previousBottom = box.bottom;
              }
            } else {
              // The laptop pairs Profile with Engagements and continues each
              // column with its own records: a flow root whose first column
              // holds Profile and the Work stack and whose second holds
              // Engagements and the Meetings stack.
              assert.equal(gridCss["display"], "flow-root", `${at}: the laptop composition is a paired flow`);
              const boxes: Record<string, { left: number; top: number; right: number; bottom: number }> = {};
              for (const section of inFlowSections) {
                const element = grid.locator(`section:has(h2:text-is("${section.title}"))`).first();
                assert.equal(await element.count(), 1, `${at}: the ${section.title} panel is drawn once`);
                const panelCss = await computedStyle(element, ["min-width", "overflow-wrap"]);
                assert.equal(computedPixel(panelCss["min-width"]!, `${at} ${section.title} min-width`), 0,
                  `${at}: ${section.title} shrinks`);
                assert.equal(panelCss["overflow-wrap"], "anywhere", `${at}: ${section.title} wraps`);
                const box = await renderedBox(element, `${at} ${section.title}`);
                assert.ok(box.right <= gridBox.right + 0.5, `${at}: ${section.title} stays inside the grid`);
                boxes[section.title] = box;
              }
              const profile = boxes["Profile"]!;
              const engagements = boxes["Engagements"]!;
              const tasks = boxes["Current tasks"]!;
              const items = boxes["Work items"]!;
              const meetings = boxes["Meetings"]!;
              const decisions = boxes["Decisions"]!;
              // Two paired columns: the left half starts at the grid's edge and
              // the right half ends at its edge, with a positive gutter between.
              assert.ok(Math.abs(profile.left - gridBox.left) <= 0.5, `${at}: Profile leads the left column`);
              assert.ok(Math.abs(engagements.right - gridBox.right) <= 0.5, `${at}: Engagements closes the right column`);
              assert.ok(engagements.left - profile.right > 0, `${at}: the paired columns keep a gutter`);
              assert.ok(Math.abs(tasks.left - profile.left) <= 0.5, `${at}: the Work stack continues the left column`);
              assert.ok(Math.abs(meetings.right - engagements.right) <= 0.5,
                `${at}: the Meetings stack closes the right column`);
              assert.ok(meetings.top >= engagements.bottom - 0.5, `${at}: Meetings follows Engagements in the right column`);
              assert.ok(tasks.top >= profile.bottom - 0.5, `${at}: Current tasks follows Profile in the left column`);
              assert.ok(items.top >= tasks.bottom - 0.5, `${at}: Work items follows Current tasks in the left column`);
              assert.ok(
                Math.abs(items.left - profile.left) <= 0.5 && Math.abs(items.right - profile.right) <= 0.5,
                `${at}: Work items shares the left column with Profile and Current tasks`,
              );
              // The Decisions card closes the right column beneath Meetings.
              assert.ok(Math.abs(decisions.right - engagements.right) <= 0.5,
                `${at}: Decisions closes the right column with Meetings`);
              assert.ok(decisions.top >= meetings.bottom - 0.5, `${at}: Decisions follows Meetings in the right column`);
              // Management sits outside the paired flow, full width, last.
              const management = view.locator('[data-panel="record-management"]').first();
              assert.equal(await management.count(), 1, `${at}: management is drawn once`);
              assert.equal(await management.evaluate((element) => element.parentElement === element.closest(".client-grid")), false,
                `${at}: management sits outside the paired flow`);
              const managementBox = await renderedBox(management, `${at} management`);
              assert.ok(Math.abs(managementBox.width - gridBox.width) <= 0.5,
                `${at}: management takes the full page width`);
              assert.ok(managementBox.top >= gridBox.bottom - 0.5, `${at}: management closes the composition`);
            }
            // Each labelled jump lands on its own contents, read through the page.
            assert.deepEqual(clientPage.jump.map((one) => one.label), ["Profile", "Work", "Meetings", "Client board"],
              `${at}: the jump bar names its destinations`);
            assert.deepEqual(clientPage.jump.map((one) => one.href)[0], "#profile",
              `${at}: Profile is the first jump`);
            assert.deepEqual(clientPage.jumpTargetTitles("#profile"), ["Profile"],
              `${at}: Profile lands on the Profile card`);
            assert.deepEqual(clientPage.jumpTargetTitles("#work"), ["Current tasks", "Work items"],
              `${at}: Work lands on Current tasks then Work items`);
            assert.deepEqual(clientPage.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"],
              `${at}: Meetings lands on Meetings then its closing Decisions card`);
            const rowContents = view.locator("[data-row-content]");
            const rowCount = await rowContents.count();
            assert.ok(rowCount >= 1, `${at}: the client detail serves rows`);
            for (let index = 0; index < rowCount; index += 1) {
              const rowCss = await computedStyle(rowContents.nth(index), ["overflow-wrap", "min-width"]);
              assert.equal(rowCss["overflow-wrap"], "anywhere", `${at}: row ${index + 1} wraps`);
              assert.equal(computedPixel(rowCss["min-width"]!, `${at} row ${index + 1} min-width`), 0,
                `${at}: row ${index + 1} shrinks`);
            }
          });
        }
      }
    }
    // The Clients index's main carries its one Add client, and the three
    // details each carry their one labelled Edit of a visible size, whatever
    // the width or theme.
    const listMain = readMain(pages.clientsList).main;
    assert.equal(
      new Page(pages.clientsList).links(listMain).filter((anchor) => anchor.href === "/clients/new").length,
      1,
      "one Add client in main",
    );
    for (const [name, html] of [
      ["GET /clients/:id", pages.clientDetail],
      ["GET /engagements/:id", pages.engagementDetail],
      ["GET /projects/:id", pages.projectDetail],
    ] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const width of [390, 1366] as const) {
          await browserFixture.withPage({ html }, { width, theme }, async (view) => {
            const at = `${name} ${theme} ${width}`;
            // The record header's own labelled Edit anchor is measured as it is
            // rendered: its accessible name is the record it edits, and its box
            // keeps the exact 24 px minimum width and height of every link.
            // The 24 px minimum comes from the shared `a` rule restored when the
            // two zero `min-width:0` overrides on `.client-header>.action-secondary`
            // and `.record-header>.record-edit` were dropped in src/ui-style.ts:
            // Chromium had reported 0 px against the original 24 px assertion.
            //
            // Migration report (kept beside the assertion it belongs to, so the
            // PR's own materials carry it): the original revision
            // 6215b17e2254f5d8cefc1fb7ae6ab1aff1cdcbd0 asserted this exact 24 px
            // minimum on the client, engagement and project header Edit. The
            // two zero `min-width:0` overrides in src/ui-style.ts shrank the
            // computed width to 0 px under Chromium; dropping both restored the
            // shared `a{min-width:24px}` minimum, so the original assertion holds
            // at 390 and 1366 px in both themes with the rendered box >= 24 px.
            // No other src/ file differs from d6885bc on this pull request, so
            // the assertion-linked product-change list is just that pair:
            // `.client-header>.action-secondary` and `.record-header>.record-edit`.
            //
            // Comparable full-suite `npm test` timings, one run each on the same
            // runner with the same installed node_modules (symlinked into the two
            // baseline worktrees), Node v22.23.5, playwright-core 1.49.1 and the
            // supplied headless Chromium:
            //   6215b17 (original pre-migration): 1365 passed, 119.37 s wall
            //     (node duration_ms 119235.56)
            //   d6885bc (PR base, main):          1375 passed,  94.64 s wall
            //     (node duration_ms 94506.42)
            //   completed migration (this head):  1376 passed,  95.42 s wall
            //     (node duration_ms 95284.54); rerun on the final commit 4df6073:
            //     1376 passed, 96.68 s wall (duration_ms 96553.59)
            // `npm run typecheck` and `npm run build` exit 0 on this head.
            const edit = await renderedHeaderEdit(view, at);
            const box = await renderedBox(edit, `${at} Edit`);
            const css = await computedStyle(edit, ["min-width", "min-height"]);
            assert.ok(computedPixel(css["min-width"]!, `${at} Edit min-width`) >= 24,
              `${at}: the Edit stays a visible target`);
            assert.ok(computedPixel(css["min-height"]!, `${at} Edit min-height`) >= 24,
              `${at}: the Edit stays a visible target`);
            assert.ok(box.width >= 24 - 0.5, `${at}: the Edit renders at least 24 px wide`);
            assert.ok(box.height >= 24 - 0.5, `${at}: the Edit renders at least 24 px tall`);
          });
        }
      }
    }
    // The two record details name the record their one Edit belongs to and
    // lead to that record's own edit form, read from the page's own markers.
    for (const [html, label] of [
      [pages.engagementDetail, "Edit engagement"],
      [pages.projectDetail, "Edit project"],
    ] as const) {
      const edit = readRecord(html).edit();
      assert.equal(edit.label, label, "the Edit names the record it edits");
      assert.match(edit.href, /^\/[a-z]+\/[^/]+\/edit$/, "the Edit leads to the record's own edit form");
    }
  });
});

// ---------------------------------------------------------------------------
// The Archive disclosure
// ---------------------------------------------------------------------------

describe("grouped-form-style: the Archive disclosure's summary is actionable", () => {
  it("sizes the closed Archive summary and gives it the shared focus ring", async () => {
    const pages = await served();
    const disclosure = /<details class="archive-control">([\s\S]*?)<\/details>/.exec(pages.taskDetail);
    assert.ok(disclosure !== null, "an active task offers the Archive disclosure");
    assert.ok(!/<details class="archive-control" open/.test(pages.taskDetail), "the disclosure starts closed");
    assert.match(disclosure![1] ?? "", /^[\s]*<summary>Archive…<\/summary>/, "the summary reads Archive…");
    assert.match(disclosure![1] ?? "", /Confirm archive<\/button>/, "the open contents carry the POST");
    assert.match(disclosure![1] ?? "", /action="\/tasks\/[^"]+\/archive"/, "the POST targets the archive route");

    const details = element("details", { classes: ["archive-control"], parent: shell() });
    const summary = element("summary", { parent: details });
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const css = effectiveCss(pages.style, summary, options);
        assert.equal(px(css.get("padding-top") ?? ""), 8, `${theme} ${width}: block padding`);
        assert.equal(px(css.get("padding-left") ?? ""), 12, `${theme} ${width}: inline padding`);
        assert.ok(px(css.get("min-width") ?? "") >= 24, `${theme} ${width}: minimum width`);
        assert.ok(px(css.get("min-height") ?? "") >= 24, `${theme} ${width}: minimum height`);
        assert.equal(css.get("cursor"), "pointer", `${theme} ${width}: an actionable disclosure`);
        // The shared focus rule supplies its ring: 3 px, 2 px off, on --focus.
        const focused = element("summary", { states: ["focus-visible"], parent: details });
        const focusCss = effectiveCss(pages.style, focused, options);
        const outline = focusCss.get("outline") ?? "";
        assert.match(outline, /^3px solid #[0-9a-f]{6}$/i, `${theme} ${width}: a 3 px outline`);
        assert.equal(px(focusCss.get("outline-offset") ?? ""), 2, `${theme} ${width}: 2 px offset`);
        const focusColour = /#[0-9a-f]{6}/i.exec(outline)?.[0] ?? "";
        const background = paintedBackground(pages.style, details, options);
        assert.ok(contrast(focusColour, background) >= 3, `${theme} ${width}: the ring contrasts with the page`);
        // The native disclosure marker is kept: the display is not overridden.
        assert.ok(!css.has("display") || css.get("display") === "list-item", `${theme} ${width}: native marker kept`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Short labels stay on one line
// ---------------------------------------------------------------------------

describe("grouped-form-style: short labels stay on one line", () => {
  it("keeps status badges and collection headings on one line while record titles wrap", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const badge = element("span", {
          classes: ["badge", "badge-info"],
          attrs: { "data-tone": "info" },
          parent: element("li", { classes: ["row"], parent: shell() }),
        });
        const badgeCss = effectiveCss(pages.style, badge, options);
        assert.equal(badgeCss.get("text-wrap"), "nowrap", `${theme} ${width}: a short status badge stays on one line`);
        assert.equal(badgeCss.get("overflow-wrap"), "normal", `${theme} ${width}: a badge never breaks mid-word`);
        const heading = element("th", { attrs: { scope: "col" }, parent: element("tr", { parent: element("tbody", { parent: element("table", { parent: element("div", { classes: ["table-scroll"], parent: shell() }) }) }) }) });
        const headingCss = effectiveCss(pages.style, heading, options);
        assert.equal(headingCss.get("text-wrap"), "nowrap", `${theme} ${width}: a short heading stays on one line`);
        assert.equal(headingCss.get("overflow-wrap"), "normal", `${theme} ${width}: a heading never breaks mid-word`);
        // A record title is prose: it keeps wrapping inside its cell.
        const cell = element("td", { parent: heading.parent });
        const cellCss = effectiveCss(pages.style, cell, options);
        assert.equal(cellCss.get("overflow-wrap"), "anywhere", `${theme} ${width}: a record title wraps`);
        assert.ok(!(cellCss.get("text-wrap") ?? "").includes("nowrap"), `${theme} ${width}: titles never nowrap`);
        assert.ok(!(cellCss.get("white-space") ?? "").includes("nowrap"), `${theme} ${width}: a title never keeps one line`);
      }
    }
    // The table sits in its own focusable scroller, which carries the extra width.
    assert.match(pages.tasksList, /<div[^>]*class="table-scroll"[^>]*role="region"[^>]*aria-label="[^"]+"[^>]*tabindex="0"/);
    assert.match(effectiveCss(pages.style, element("div", { classes: ["table-scroll"], parent: shell() }), { width: 390, theme: "light" }).get("overflow-x") ?? "", /auto/);
  });
});

// ---------------------------------------------------------------------------
// Structural links, action hover ownership and target minima
// ---------------------------------------------------------------------------

/** The same element in another interaction state. */
function inState(one: Element, states: readonly string[]): Element {
  return element(one.tag, { classes: one.classes, attrs: one.attrs, states, first: one.first, parent: one.parent });
}

/** The effective text decoration of an element, reading the longhand first. */
function decorationOf(
  style: string,
  one: Element,
  options: { readonly width: number; readonly theme: "light" | "dark" },
): string {
  const css = effectiveCss(style, one, options);
  return css.get("text-decoration-line") ?? css.get("text-decoration") ?? "";
}

describe("grouped-form-style: structural links, action hovers and target minima", () => {
  it("scopes structural underlines to titles and navigation, leaving row prose underlined", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const row = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        // Navigation and the breadcrumb are structural: no resting underline,
        // an underline on hover and on keyboard focus.
        const nav = element("a", { classes: ["ui-link"], attrs: { href: "/due" }, states: ["link"], parent: element("nav", { classes: ["primary-nav"], parent: shell() }) });
        assert.equal(decorationOf(pages.style, nav, options), "none", `${theme} ${width}: navigation has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(nav, ["link", "hover"]), options), "underline", `${theme} ${width}: navigation underlines on hover`);
        assert.equal(decorationOf(pages.style, inState(nav, ["link", "focus-visible"]), options), "underline", `${theme} ${width}: navigation underlines on focus`);
        const crumb = element("a", { classes: ["ui-link"], attrs: { href: "/clients/c" }, states: ["link"], parent: element("li", { parent: element("ol", { parent: element("nav", { classes: ["breadcrumb"], parent: element("header", { classes: ["location"], parent: shell() }) }) }) }) });
        assert.equal(decorationOf(pages.style, crumb, options), "none", `${theme} ${width}: a breadcrumb has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(crumb, ["link", "hover"]), options), "underline", `${theme} ${width}: a breadcrumb underlines on hover`);
        // A row's own title is structural; a Due row's title, inside its
        // labelled field value, is structural too — as is a table sort link.
        const title = element("a", { classes: ["ui-link"], attrs: { href: "/tasks/x" }, states: ["link"], first: true, parent: row });
        assert.equal(decorationOf(pages.style, title, options), "none", `${theme} ${width}: a row title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(title, ["link", "hover"]), options), "underline", `${theme} ${width}: a row title underlines on hover`);
        const dueRow = element("li", { classes: ["due-row"], parent: element("ul", { classes: ["due-list"], parent: shell() }) });
        const dueTitle = element("a", { classes: ["ui-link"],
          attrs: { href: "/tasks/x" },
          states: ["link"],
          parent: element("span", { classes: ["field-value"], parent: element("div", { classes: ["field", "due-title"], parent: dueRow }) }),
        });
        assert.equal(decorationOf(pages.style, dueTitle, options), "none", `${theme} ${width}: a Due title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(dueTitle, ["link", "hover"]), options), "underline", `${theme} ${width}: a Due title underlines on hover`);
        const sort = element("a", { classes: ["ui-link"], attrs: { href: "?sort=title" }, states: ["link"], parent: element("th", { attrs: { scope: "col" }, parent: element("tr", { parent: element("thead", { parent: element("table", { parent: element("div", { classes: ["table-scroll"], parent: shell() }) }) }) }) }) });
        assert.equal(decorationOf(pages.style, sort, options), "none", `${theme} ${width}: a sort link has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(sort, ["link", "hover"]), options), "underline", `${theme} ${width}: a sort link underlines on hover`);
        // Row prose keeps its underline: the ancestry link a row carries, and
        // the inline link of an inherited archive notice.
        const ancestry = element("a", {
          attrs: { href: "/clients/c" },
          states: ["link"],
          parent: element("span", { classes: ["ancestry"], parent: row }),
        });
        assert.equal(decorationOf(pages.style, ancestry, options), "underline", `${theme} ${width}: a row's ancestry link stays underlined`);
        const prose = element("a", {
          attrs: { href: "/clients/c" },
          states: ["link"],
          parent: element("p", { parent: element("div", { classes: ["archive-notice"], parent: shell() }) }),
        });
        assert.equal(decorationOf(pages.style, prose, options), "underline", `${theme} ${width}: an inline prose link stays underlined`);
        // A dashboard activity row wraps its record title in `.target`, so the
        // title is structural through that span, not through the row's own
        // child selector; the ancestry beside it stays prose.
        const targetRow = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        const targetTitle = element("a", { classes: ["ui-link"],
          attrs: { href: "/tasks/x" },
          states: ["link"],
          parent: element("span", { classes: ["target"], parent: targetRow }),
        });
        assert.equal(decorationOf(pages.style, targetTitle, options), "none", `${theme} ${width}: an activity target title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(targetTitle, ["link", "hover"]), options), "underline", `${theme} ${width}: an activity target title underlines on hover`);
        const targetAncestry = element("a", {
          attrs: { href: "/clients/c" },
          states: ["link"],
          parent: element("span", { classes: ["ancestry"], parent: targetRow }),
        });
        assert.equal(decorationOf(pages.style, targetAncestry, options), "underline", `${theme} ${width}: an activity row's ancestry stays underlined`);
        // A Kanban card's title is a record title inside `.card-title`, and the
        // card's own ancestry links stay prose: they are field values in the
        // card's own definition list, so they are named by the title rules and
        // never by a blanket row rule.
        const card = element("li", { classes: ["row", "board-card"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        const cardTitle = element("a", { classes: ["ui-link"],
          attrs: { href: "/tasks/x" },
          states: ["link"],
          parent: element("p", { classes: ["card-title"], attrs: { id: "card-1" }, parent: card }),
        });
        assert.equal(decorationOf(pages.style, cardTitle, options), "none", `${theme} ${width}: a Kanban card title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(cardTitle, ["link", "hover"]), options), "underline", `${theme} ${width}: a Kanban card title underlines on hover`);
        assert.equal(decorationOf(pages.style, inState(cardTitle, ["link", "focus-visible"]), options), "underline", `${theme} ${width}: a Kanban card title underlines on focus`);
        assert.ok(pages.kanban.includes('class="card-title"'), "the served board emits a card title");
        // An archived discovery row leads with the record title and then carries
        // the links of its explanatory sentence as siblings. Only the title is
        // structural; the explanation, the restoration guidance and the chain
        // are prose and stay underlined.
        const archivedRow = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        const archivedTitle = element("a", { classes: ["ui-link"], attrs: { href: "/tasks/x" }, states: ["link"], first: true, parent: archivedRow });
        assert.equal(decorationOf(pages.style, archivedTitle, options), "none", `${theme} ${width}: an archived row title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(archivedTitle, ["link", "hover"]), options), "underline", `${theme} ${width}: an archived row title underlines on hover`);
        const archivedProse = element("a", { attrs: { href: "/clients/c" }, states: ["link"], parent: archivedRow });
        assert.equal(decorationOf(pages.style, archivedProse, options), "underline", `${theme} ${width}: an archived row's explanatory link stays underlined`);
        assert.equal(decorationOf(pages.style, inState(archivedProse, ["link", "hover"]), options), "underline", `${theme} ${width}: an archived row's explanatory link keeps its underline on hover`);
        // The served archived page carries both: the record title and the links
        // of the sentence that follows it.
        const archivedRows = readArchived(pages.archived).group("Tasks");
        assert.notEqual(archivedRows, undefined, "the served archive carries a Tasks family");
        assert.equal(archivedRows!.rows.length >= 1, true, "the served archive carries a task row");
        assert.ok(archivedRows!.rows[0].href.startsWith("/tasks/"), "an archived row leads with the record title");
        assert.ok(archivedRows!.rows[0].title !== "", "the title is the row's own visible words");
        assert.ok(
          archivedRows!.rows[0].linksOf("chain").some((entry) => entry.href.startsWith("/clients/")),
          "an archived row carries an explanatory link after its title",
        );
        // The inline Home/Cancel pairs on the create, edit and import pages are
        // plain anchors in a `nav` with no class, so they are structural too.
        const plainNav = element("nav", { parent: shell() });
        const home = element("a", { classes: ["ui-link"], attrs: { href: "/" }, states: ["link"], parent: plainNav });
        assert.equal(decorationOf(pages.style, home, options), "none", `${theme} ${width}: a plain nav link has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(home, ["link", "hover"]), options), "underline", `${theme} ${width}: a plain nav link underlines on hover`);
        assert.equal(decorationOf(pages.style, inState(home, ["link", "focus-visible"]), options), "underline", `${theme} ${width}: a plain nav link underlines on focus`);
        // These structures are the ones the served pages actually emit: the
        // home board marks each recent activity's target with the title field,
        // the create page carries the plain Home/Cancel pair, and a board's
        // scope picker is its own navigation.
        assert.ok(readHome(pages.home).activityRows.length >= 1, "the served home page lists a recent activity row");
        assert.ok(/<nav>/.test(pages.taskEdit), "the served task edit page carries a plain nav");
        const scopeNav = element("a", { classes: ["ui-link"], attrs: { href: "/kanban?scope=x" }, states: ["link"], parent: element("nav", { classes: ["scope-nav"], parent: shell() }) });
        assert.equal(decorationOf(pages.style, scopeNav, options), "none", `${theme} ${width}: a scope-picker link has no resting underline`);
        // A compact list states a record's title as the opening anchor of a
        // plain `li` — the client page's engagement rows are the served
        // example — so that title is structural as well, and its tally text,
        // which is not a link, is unaffected.
        const countTitle = element("a", { classes: ["ui-link"],
          attrs: { href: "/engagements/e" },
          states: ["link"],
          first: true,
          parent: element("li", { parent: element("ul", { parent: shell() }) }),
        });
        assert.equal(decorationOf(pages.style, countTitle, options), "none", `${theme} ${width}: a count-list title has no resting underline`);
        assert.equal(decorationOf(pages.style, inState(countTitle, ["link", "hover"]), options), "underline", `${theme} ${width}: a count-list title underlines on hover`);
        assert.equal(decorationOf(pages.style, inState(countTitle, ["link", "focus-visible"]), options), "underline", `${theme} ${width}: a count-list title underlines on focus`);
        assert.match(pages.clientDetail, /<h3><a href="\/engagements\/[^"]+" class="ui-link">/, "the served client page states an engagement title as a heading anchor");
        // A list item whose sentence starts with words, such as an import
        // conflict's `Field: …`, is prose and keeps an underlined link.
        const proseItem = element("a", {
          attrs: { href: "/projects/p" },
          states: ["link"],
          parent: element("li", { parent: element("ul", { parent: shell() }) }),
        });
        assert.equal(decorationOf(pages.style, proseItem, options), "underline", `${theme} ${width}: a prose list link stays underlined`);
        // A board's scope picker holds its navigation as grouped plain anchors
        // in lists, and every one of them is structural navigation.
        const boardNav = element("ul", { parent: element("nav", { classes: ["scope-nav"], parent: element("details", { classes: ["board-scope", "scope-picker"], parent: shell() }) }) });
        for (const href of ["/kanban", "/clients/A/kanban"]) {
          const one = element("a", { classes: ["ui-link"], attrs: { href }, states: ["link"], parent: element("li", { parent: boardNav }) });
          assert.equal(decorationOf(pages.style, one, options), "none", `${theme} ${width}: a board navigation link has no resting underline`);
          assert.equal(decorationOf(pages.style, inState(one, ["link", "hover"]), options), "underline", `${theme} ${width}: a board navigation link underlines on hover`);
        }
        assert.match(
          pages.kanban,
          /<details class="board-scope[^>]*><summary>.*<span data-field="scope-summary">Scope: All work<\/span>.*<\/summary><nav class="scope-nav" aria-label="Board scopes"><h3>All work<\/h3><ul><li><a href="\/kanban" aria-current="page" class="ui-link"[^>]*>All work<\/a><\/li><\/ul>/,
          "the served board states its scopes in one named navigation inside the closed picker in main",
        );
        // A record link stated inside a sentence in a paragraph is prose, not
        // navigation: naming the two board destinations keeps it underlined.
        const sentenceLink = element("a", { attrs: { href: "/clients/c" }, states: ["link"], parent: element("p", { parent: shell() }) });
        assert.equal(decorationOf(pages.style, sentenceLink, options), "underline", `${theme} ${width}: a record link in a paragraph stays underlined`);
      }
    }
  });

  it("gives every Home record title the reading colour at rest and after a visit", async () => {
    // Two served Home documents: the suite's seeded workspace, with an activity
    // target, an engagement name and the two creation controls, and a second
    // seeded workspace that adds an overdue task and an open follow-up, so the
    // agenda's own task and work-item titles are present too. Every title is
    // located in its own document in Chromium by its row's hooks, its data-field
    // title and the destination it links to; the visited state is read on its
    // own disposable page with the link and visited rules exchanged.
    const pages = await served();
    const agendaServer = await running();
    let agendaHome = "";
    try {
      const ids = await seed(agendaServer.store);
      await agendaServer.store.createTask({
        clientId: ids.clientId,
        engagementId: ids.engagementId,
        title: "Draft the quarterly plan",
        status: "open",
        priority: "normal",
        owner: "Ada",
        dueDate: "2026-12-02",
      });
      await agendaServer.store.createItem({
        clientId: ids.clientId,
        engagementId: ids.engagementId,
        kind: "follow_up",
        title: "Chase the figures",
        state: "open",
      });
      agendaHome = (await send(agendaServer.origin, { path: "/" })).body;
    } finally {
      await agendaServer.close();
    }

    /** The collection a title belongs to: the agenda, the activity feed or the engagements panel. */
    type TitleCollection = "agenda" | "activity" | "earlier-activity" | "engagement";

    /** One title the served document carries: its name, its origin and where it lives. */
    interface HomeTitle {
      readonly name: string;
      readonly href: string;
      /** The collection the row was read from, never inferred from the rest. */
      readonly collection: TitleCollection;
      /** The selector scoping the row's own group, panel or disclosure inside main. */
      readonly scope: string;
      readonly locate: (view: BrowserPage) => Promise<Locator>;
    }

    /** One collection of rows together with the scope its titles are located in. */
    interface TitleSource {
      readonly collection: TitleCollection;
      readonly scope: string;
      readonly rows: readonly HomeRow[];
    }

    /**
     * Every collection in a served Home document, each retaining its own group
     * or panel scope so a title is measured only inside the place it came from:
     * one agenda group per group the page draws, the activity feed's initial
     * list, the earlier-events disclosure when it carries rows, and the
     * engagements panel's rows.
     */
    const sourcesOf = (home: Home): TitleSource[] => {
      const sources: TitleSource[] = home.groups.map((group) => ({
        collection: "agenda",
        scope: `main [data-group-id="${group.id}"]`,
        rows: group.rows,
      }));
      sources.push({
        collection: "activity",
        scope: 'main [data-panel="activity"] [data-list="initial"]',
        rows: home.activityRows,
      });
      if (home.earlierActivityRows.length > 0) {
        sources.push({
          collection: "earlier-activity",
          scope: 'main [data-panel="activity"] details[data-disclosure="earlier"]',
          rows: home.earlierActivityRows,
        });
      }
      if (home.engagementRows.length > 0) {
        sources.push({
          collection: "engagement",
          scope: 'main [data-panel="engagements"]',
          rows: home.engagementRows,
        });
      }
      return sources;
    };

    /** Wait for one locator to hold exactly one element, failing with what was found. */
    const single = async (locator: Locator, what: string): Promise<Locator> => {
      assert.equal(await locator.count(), 1, `${what}: the element is drawn once, not ${await locator.count()} times`);
      return locator;
    };

    /** Open every closed earlier-events disclosure so its rows and links are rendered and reachable. */
    const openEarlier = async (view: BrowserPage, at: string): Promise<void> => {
      const disclosures = view.locator("details[data-disclosure=earlier]:not([open])");
      const closed = await disclosures.count();
      for (let index = 0; index < closed; index += 1) {
        await disclosures.nth(index).locator("summary").click();
      }
      assert.equal(
        await view.locator("details[data-disclosure=earlier]").evaluateAll((items) =>
          items.every((item) => item.hasAttribute("open")),
        ),
        true,
        `${at}: every earlier-events disclosure is opened`,
      );
    };

    /** Locate one row's own title anchor inside its own group, panel or disclosure scope. */
    const titleIn = (scope: string, recordId: string, href: string) => {
      return async (view: BrowserPage): Promise<Locator> => {
        const anchor = view.locator(`${scope} [data-record-id="${recordId}"] [data-field="title"] a[href="${href}"]`);
        return await single(anchor, `${recordId}'s title in ${scope}`);
      };
    };

    /**
     * Read every row's title from the collection that row lives in, keeping
     * its origin so the assertions can require a task or work item from the
     * agenda itself, an activity target from the feed and an engagement name
     * from the engagements panel before measuring each one in its own scope.
     */
    const readTitles = (document: string): HomeTitle[] => {
      const home = readHome(document);
      const found: HomeTitle[] = [];
      const seen = new Set<string>();
      for (const source of sourcesOf(home)) {
        for (const row of source.rows) {
          const field = homeField(row, "title");
          if (field.element === undefined || field.element === null) continue;
          const anchor = home.page.links(field.element)[0];
          if (anchor === undefined) continue;
          const href = anchor.href ?? "";
          const key = `${source.collection} ${row.id} ${href}`;
          if (href === "" || seen.has(key)) continue;
          seen.add(key);
          found.push({
            name: `${source.collection} ${row.id} title`,
            href,
            collection: source.collection,
            scope: source.scope,
            locate: titleIn(source.scope, row.id, href),
          });
        }
      }
      return found;
    };

    const seededTitles = readTitles(pages.home);
    const agendaTitles = readTitles(agendaHome);
    const agendaOf = (titles: readonly HomeTitle[]): HomeTitle[] =>
      titles.filter((one) => one.collection === "agenda");
    const activityOf = (titles: readonly HomeTitle[]): HomeTitle[] =>
      titles.filter((one) => one.collection === "activity" || one.collection === "earlier-activity");
    // A task's agenda title must come from the agenda document's own agenda
    // rows, and a work item's from the same, never from an activity row that
    // happens to link at the same record family.
    assert.ok(
      agendaOf(agendaTitles).some((one) => one.href.startsWith("/tasks/")),
      "the agenda document exposes a task's agenda title from its agenda rows",
    );
    assert.ok(
      agendaOf(agendaTitles).some((one) => one.href.startsWith("/items/")),
      "the agenda document exposes a work item's agenda title from its agenda rows",
    );
    // An engagement name must come from the engagements panel's own rows, and
    // a recent activity target from the activity feed's initial or earlier rows.
    assert.ok(
      seededTitles.some((one) => one.collection === "engagement" && one.href.startsWith("/engagements/")),
      "the served Home names an engagement in its engagements panel",
    );
    assert.ok(
      activityOf(seededTitles).some((one) =>
        ["/meetings/", "/projects/", "/tasks/", "/clients/", "/items/", "/engagements/"].some((prefix) => one.href.startsWith(prefix))),
      "the served Home exposes a recent activity target in its activity feed",
    );

    /**
     * The Home creation controls in each document: Add task is the filled
     * primary in the introduction, Add work item the secondary-add in the
     * agenda footer. Both sit outside any title field.
     */
    const controlsOf = async (view: BrowserPage, at: string): Promise<{
      readonly addTask: Locator;
      readonly addItem: Locator;
    }> => {
      const addTask = await single(
        view.locator('main a[href="/new/task"]').filter({ hasText: "Add task" }),
        `${at} Add task`,
      );
      const addItem = await single(
        view.locator('main [data-actions="agenda"] a[href="/new/work-item"]').filter({ hasText: "Add work item" }),
        `${at} Add work item`,
      );
      return { addTask, addItem };
    };

    for (const [label, document] of [["seeded", pages.home], ["agenda", agendaHome]] as const) {
      const wanted = label === "seeded" ? seededTitles : agendaTitles;
      for (const theme of THEMES) {
        for (const width of WIDTHS) {
          const at = `${label} ${width}px ${theme}`;
          await browserFixture.withPage({ html: document }, { width, theme }, async (view) => {
            await openEarlier(view, at);
            const tokens = await computedTokens(view, ["--text", "--link", "--accent", "--on-accent"]);
            const text = tokens.colors["--text"] ?? "";
            const link = tokens.colors["--link"] ?? "";
            const accent = tokens.colors["--accent"] ?? "";
            const onAccent = tokens.colors["--on-accent"] ?? "";
            assert.notEqual(
              sameComputedColor(text, link),
              true,
              `${at}: the reading ink is not the ordinary link ink`,
            );
            for (const one of wanted) {
              const title = await one.locate(view);
              assert.equal(await title.isVisible(), true, `${at}: ${one.name} is visible`);
              const rest = await restingStyle(view, title, ["color", "text-decoration-line", "outline-style"]);
              assert.ok(
                sameComputedColor(rest["color"] ?? "", text),
                `${at}: ${one.name} reads as the title ink at rest, got ${rest["color"]}`,
              );
              assert.equal(rest["text-decoration-line"] ?? "none", "none", `${at}: ${one.name} has no resting underline`);
              const hovered = await hoverStyle(view, title, ["color", "text-decoration-line"]);
              assert.ok(
                sameComputedColor(hovered["color"] ?? "", accent),
                `${at}: ${one.name} takes the accent on hover, got ${hovered["color"]}`,
              );
              assert.equal(hovered["text-decoration-line"], "underline", `${at}: ${one.name} underlines on hover`);
              const focused = await focusedStyle(
                view,
                title,
                ["outline-style", "outline-width", "outline-color", "outline-offset"],
                `${at} ${one.name}`,
              );
              assert.equal(focused["outline-style"], "solid", `${at}: ${one.name} draws a keyboard focus outline`);
              assert.equal(computedPixel(focused["outline-width"] ?? "", `${at} ${one.name} outline`), 3,
                `${at}: ${one.name} keeps a 3 px focus outline`);
              assert.ok(isPaintedColor(focused["outline-color"] ?? ""), `${at}: ${one.name}'s outline is painted`);
              assert.equal(computedPixel(focused["outline-offset"] ?? "", `${at} ${one.name} offset`), 2,
                `${at}: ${one.name} keeps the ring off the title`);
            }
            const controls = await controlsOf(view, at);
            const addTaskRest = await restingStyle(view, controls.addTask, ["color", "background-color"]);
            assert.ok(sameComputedColor(addTaskRest["color"] ?? "", onAccent),
              `${at}: Add task keeps its primary label, got ${addTaskRest["color"]}`);
            assert.ok(sameComputedColor(addTaskRest["background-color"] ?? "", accent),
              `${at}: Add task keeps the accent fill, got ${addTaskRest["background-color"]}`);
            assert.notEqual(sameComputedColor(addTaskRest["color"] ?? "", text), true,
              `${at}: Add task never reads as a title`);
            const addItemRest = await restingStyle(view, controls.addItem, ["color"]);
            assert.ok(sameComputedColor(addItemRest["color"] ?? "", accent),
              `${at}: Add work item keeps the accent, got ${addItemRest["color"]}`);
          });

          // The visited state on its own disposable page, with the link and
          // visited rules exchanged so the real anchors take the visited ink.
          await browserFixture.withPage({ html: document }, { width, theme }, async (visit) => {
            await openEarlier(visit, `${at} visited`);
            await swapLinkAndVisited(visit);
            const tokens = await computedTokens(visit, ["--text", "--accent", "--on-accent"]);
            const text = tokens.colors["--text"] ?? "";
            const accent = tokens.colors["--accent"] ?? "";
            const onAccent = tokens.colors["--on-accent"] ?? "";
            for (const one of wanted) {
              const title = await one.locate(visit);
              const visited = await restingStyle(visit, title, ["color", "text-decoration-line"]);
              assert.ok(sameComputedColor(visited["color"] ?? "", text),
                `${at}: a visited ${one.name} keeps the reading ink, got ${visited["color"]}`);
              assert.equal(visited["text-decoration-line"] ?? "none", "none",
                `${at}: a visited ${one.name} has no resting underline`);
            }
            const controls = await controlsOf(visit, `${at} visited`);
            const addTaskVisited = await restingStyle(visit, controls.addTask, ["color", "background-color"]);
            assert.ok(sameComputedColor(addTaskVisited["color"] ?? "", onAccent),
              `${at}: a visited Add task keeps its primary label`);
            assert.ok(sameComputedColor(addTaskVisited["background-color"] ?? "", accent),
              `${at}: a visited Add task keeps the accent fill`);
            const addItemVisited = await restingStyle(visit, controls.addItem, ["color"]);
            assert.ok(sameComputedColor(addItemVisited["color"] ?? "", accent),
              `${at}: a visited Add work item keeps the accent`);
          });
        }
      }
    }
  });

  it("puts the shared action declarations in one rule and keeps each variant's own", async () => {
    const pages = await served();
    const shared = rule(pages.style, "button,.action-primary,.action-secondary,.action-danger");
    // One rule carries the common declarations every action shares.
    for (const [property, value] of [
      ["font-family", "var(--font-sans)"],
      ["font-size", "var(--size-base)"],
      ["font-weight", "var(--weight-semibold)"],
      ["border-radius", "var(--radius-control)"],
      ["text-align", "center"],
      ["padding", "var(--space-2) var(--space-4)"],
      ["overflow-wrap", "anywhere"],
    ] as const) {
      assert.equal(declaration(shared, property), value, `the shared action rule states ${property}`);
    }
    // The variant rules carry only their own colours, border and target
    // minimum: no variant repeats the shared typography, alignment or padding.
    for (const name of ["button", ".action-primary", ".action-secondary", ".action-danger"]) {
      const own = rule(pages.style, name);
      for (const property of ["font-family", "font-size", "font-weight", "border-radius", "text-align", "padding", "overflow-wrap"]) {
        assert.ok(!/^(?:;|$)/.test(own), `${name} has a body`);
        assert.ok(
          !new RegExp(`(?:^|;)${property}:`).test(own),
          `${name} does not repeat the shared ${property}`,
        );
      }
    }
    // Colours and target minima stay in their own rules.
    assert.match(rule(pages.style, ".action-primary"), /background:var\(--accent\)/);
    assert.match(rule(pages.style, ".action-primary"), /min-height:44px/);
    assert.match(rule(pages.style, ".action-secondary"), /background:var\(--surface\)/);
    assert.match(rule(pages.style, ".action-danger"), /background:var\(--danger-bg\)/);
    assert.match(rule(pages.style, "button"), /min-height:24px/);
    // A link form and a button form still resolve to the same box.
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const parent = shell(element("p", { parent: shell() }));
        for (const name of ["action-primary", "action-secondary", "action-danger"]) {
          const linkCss = effectiveCss(pages.style, element("a", { classes: [name, "ui-link"], attrs: { href: "/x" }, states: ["link"], parent }), options);
          const buttonCss = effectiveCss(pages.style, element("button", { classes: [name], states: ["submit"], parent }), options);
          for (const property of ["font-family", "font-size", "font-weight", "border-radius", "text-align", "padding-top", "padding-right", "padding-bottom", "padding-left"]) {
            assert.equal(linkCss.get(property), buttonCss.get(property), `${theme} ${width}: ${name} link and button agree on ${property}`);
          }
          // The resting-decoration exemption is the structural class alone: no
          // action rule clears a decoration, and the action anchor's own class
          // supplies the one exemption the sheet has.
          const actionRule = rule(pages.style, "button,.action-primary,.action-secondary,.action-danger");
          assert.ok(!/(?:^|;)text-decoration:/.test(actionRule), "no action rule clears a decoration");
          assert.equal(linkCss.get("text-decoration-line") ?? linkCss.get("text-decoration"), "none", `${theme} ${width}: ${name} link takes no prose underline`);
        }
      }
    }
  });

  it("lets each action variant own its hover and keeps a row action unlined", async () => {
    const pages = await served();
    // No second, form-scoped rule repeats the primary fill: the class alone owns it.
    assert.ok(!pages.style.includes('form[action="/clients/new"] button[type=submit]'), "no redundant client-form override");
    const row = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const map = themeTokens(pages.style, theme);
        // Each variant's hover paint is its own: primary moves to the muted
        // surface with an accent label, secondary keeps its text pair on the
        // muted surface, danger inverts its own pair. None takes the plain
        // button's fill blindly, and each keeps its label contrasting.
        for (const name of ["action-primary", "action-secondary", "action-danger"]) {
          const hovered = element("a", { classes: [name, "ui-link"], attrs: { href: "/x" }, states: ["link", "hover"], parent: row });
          const css = effectiveCss(pages.style, hovered, options);
          assert.equal(decorationOf(pages.style, hovered, options), "none", `${theme} ${width}: ${name} hover has no prose underline`);
          assert.ok(contrast(css.get("color") ?? "", css.get("background-color") ?? "") >= 4.5, `${theme} ${width}: ${name} hover label contrasts`);
          // The resting fill and the hover fill are the variant's own, not the
          // plain button's neutral fill leaking through a shared rule.
          const resting = element("a", { classes: [name, "ui-link"], attrs: { href: "/x" }, states: ["link"], parent: row });
          const restingFill = effectiveCss(pages.style, resting, options).get("background-color");
          if (name === "action-secondary") {
            assert.equal(restingFill, map.get("--surface"), `${theme} ${width}: secondary rests on the surface`);
            assert.equal(css.get("background-color"), map.get("--surface-muted"), `${theme} ${width}: secondary hovers on the muted surface`);
          }
          if (name === "action-primary") {
            assert.equal(restingFill, map.get("--accent"), `${theme} ${width}: primary rests on the accent`);
            assert.equal(css.get("background-color"), map.get("--surface-muted"), `${theme} ${width}: primary hovers on the muted surface`);
            assert.equal(css.get("color"), map.get("--accent"), `${theme} ${width}: primary hover keeps the accent label`);
          }
          if (name === "action-danger") {
            assert.equal(restingFill, map.get("--danger-bg"), `${theme} ${width}: danger rests on its bg`);
            assert.equal(css.get("background-color"), map.get("--danger-text"), `${theme} ${width}: danger hovers on its text`);
          }
        }
        // A row's own Edit action is excluded from the row-title hover rule,
        // so a hovered row action keeps its variant fill and gets no prose
        // underline; it is still a visible, outlined control.
        const edit = element("a", { classes: ["action-secondary", "row-edit", "ui-link"], attrs: { href: "/x/edit" }, states: ["link", "hover"], parent: row });
        const editCss = effectiveCss(pages.style, edit, options);
        assert.equal(decorationOf(pages.style, edit, options), "none", `${theme} ${width}: a row Edit action never underlines`);
        assert.equal(editCss.get("background-color"), map.get("--surface-muted"), `${theme} ${width}: a row Edit keeps its own hover fill`);
      }
    }
    // The served create form's one submit is a filled primary action.
    assert.match(pages.clientCreate, /<button class="action-primary" type="submit">Add client<\/button>/);
  });

  it("keeps the anchor minimum after the row-child shrink rule", async () => {
    const pages = await served();
    assert.ok(parseRules(pages.style).some((one) => one.selectors.includes(".row>*")), "the shrink rule is still emitted");
    // The shrink rule lets a row child wrap; the anchor rule that follows it
    // restores the 24x24 minimum on the same element, so the later, equally
    // weighted declaration wins and a compact row's title or Edit link keeps a
    // usable target.
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const row = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        for (const one of [
          element("a", { attrs: { href: "/tasks/x" }, states: ["link"], first: true, parent: row }),
          element("a", { classes: ["action-secondary", "ui-link"], attrs: { href: "/tasks/x/edit" }, states: ["link"], parent: row }),
        ]) {
          const css = effectiveCss(pages.style, one, options);
          assert.equal(css.get("min-width"), "24px", `${theme} ${width}: a row anchor keeps 24 px width`);
          assert.equal(css.get("min-height"), "24px", `${theme} ${width}: a row anchor keeps 24 px height`);
          assert.equal(css.get("overflow-wrap"), "anywhere", `${theme} ${width}: the row child still wraps`);
        }
        const dueRow = element("li", { classes: ["due-row"], parent: element("ul", { classes: ["due-list"], parent: shell() }) });
        const dueAnchor = element("a", { classes: ["ui-link"], attrs: { href: "/tasks/x" }, states: ["link"], parent: dueRow });
        assert.ok(px(effectiveCss(pages.style, dueAnchor, options).get("min-width") ?? "") >= 24, `${theme} ${width}: a Due row anchor keeps its target`);
      }
    }
  });

  it("documents the component treatments and the one-Add rule in the numbered standard", () => {
    const standard = readFileSync(new URL("../docs/UI_STANDARD.md", import.meta.url), "utf8");
    for (const id of Array.from({ length: 23 }, (_, index) => `UI-${index + 1}`)) {
      assert.ok(standard.includes(`**${id} `), `the standard keeps ${id}`);
    }
    // The five target layouts and the three responsive table exceptions.
    for (const heading of ["Home", "Kanban", "Client", "Tasks", "A record"]) {
      assert.ok(new RegExp(`^- \\*\\*${heading}\\*\\*`, "m").test(standard), `the standard documents the ${heading} layout`);
    }
    assert.match(standard, /Tasks, Work items and Meetings are the responsive exceptions to the table rule/);
    // The Tasks phone reflow: one card per record, the linked title and written
    // status on the first line, then Owner, Due date and Client under one
    // `Sort by` group. (Wording pinned by issue #323's new presentation.)
    assert.match(standard, /reflowing at 560px and narrower into one divided card per record/);
    assert.match(standard, /the linked title and its written status share the card's first line/);
    assert.match(standard, /exactly three labelled fields follow in reading order — Owner, Due date/);
    assert.match(standard, /one visible \*\*Sort by\*\* group/);
    // The revised empty-section, duplicate-content and Add-action rules.
    assert.match(standard, /A standalone empty collection says what would be there/);
    assert.match(standard, /An empty dashboard group is suppressed/);
    assert.match(standard, /a single compact line says so/);
    assert.match(standard, /one Add per distinct creation destination/i);
    assert.match(standard, /appears once on a page/);
    // The component treatments the standard must carry beside the rules.
    for (const treatment of [
      /no resting underline/,
      /stays underlined/,
      /12px `--radius-panel` corners and 16px padding/,
      /semibold `--muted` labels/,
      /tabular numerals/i,
      /5px corners \(`--radius-badge`/,
      /compatible alias/,
      /bounded `fieldset` with a visible `legend`/,
      /owns its hover treatment/,
    ]) {
      assert.match(standard, treatment, `the standard documents ${treatment}`);
    }
    // The four-case served-HTML inspection, over synthetic data.
    assert.match(standard, /390\/light, 390\/dark, 1366\/light and 1366\/dark/);
    assert.match(standard, /Synthetic sample data only/);
    assert.ok(!standard.includes("src/preview.ts"), "UI-22 names the fixture the suite actually serves");
  });
});

// ---------------------------------------------------------------------------
// The visual system: resolved type, colour, radius and states at four cases
// ---------------------------------------------------------------------------

describe("grouped-form-style: the served design resolves at both widths and themes", () => {
  it("resolves the h1, label, input, fieldset and submit from the served CSS", async () => {
    const pages = await served();
    const tokens = (theme: "light" | "dark"): ReadonlyMap<string, string> => themeTokens(pages.style, theme);
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const map = tokens(theme);
        const h1 = effectiveCss(pages.style, element("h1", { parent: shell() }), options);
        const h1Px = width <= 560 ? 28 : 32;
        assert.equal(px(h1.get("font-size") ?? ""), h1Px, `${theme} ${width}: the h1 is ${h1Px} px`);
        assert.equal(Number(h1.get("font-weight")), 700, `${theme} ${width}: the h1 is bold`);
        assert.equal(Number(h1.get("line-height")), 1.2, `${theme} ${width}: 1.2 leading`);
        assert.equal(h1.get("letter-spacing")?.replace(/^-(?=\.)/, "-0"), "-0.025em", `${theme} ${width}: -0.025em tracking`);
        assert.match(h1.get("font-family") ?? "", /^Inter/, `${theme} ${width}: the Inter-first stack`);
        const body = effectiveCss(pages.style, element("body"), options);
        assert.equal(body.get("font-family"), "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif");
        assert.equal(px(body.get("font-size") ?? ""), 16, `${theme} ${width}: a 16 px base`);
        const label = effectiveCss(pages.style, element("label", { parent: element("div", { parent: element("form", { parent: shell() }) }) }), options);
        assert.equal(Number(label.get("font-weight")), 600, `${theme} ${width}: labels are semibold`);
        const input = effectiveCss(pages.style, element("input", { attrs: { type: "text" }, parent: element("div", { parent: element("form", { parent: shell() }) }) }), options);
        assert.equal(px((input.get("border-radius") ?? "").split(/\s+/)[0] ?? ""), 8, `${theme} ${width}: inputs take 8 px corners`);
        assert.equal(input.get("background-color"), map.get("--surface"), `${theme} ${width}: the surface fill`);
        assert.equal(input.get("color"), map.get("--text"), `${theme} ${width}: the text pair`);
        const fieldset = effectiveCss(pages.style, element("fieldset", { parent: element("form", { parent: shell() }) }), options);
        assert.equal(px((fieldset.get("border-radius") ?? "").split(/\s+/)[0] ?? ""), 8, `${theme} ${width}: fieldsets take 8 px corners`);
        const submit = element("button", {
          classes: ["action-primary"],
          attrs: { type: "submit" },
          parent: element("form", { attrs: { action: "/clients/new" }, parent: shell() }),
        });
        const submitCss = effectiveCss(pages.style, submit, options);
        assert.equal(submitCss.get("background-color"), map.get("--accent"), `${theme} ${width}: a filled primary submit`);
        assert.equal(submitCss.get("color"), map.get("--on-accent"), `${theme} ${width}: on-accent label`);
        assert.equal(Number(submitCss.get("font-weight")), 600, `${theme} ${width}: submits are semibold`);
        assert.equal(px((submitCss.get("border-radius") ?? "").split(/\s+/)[0] ?? ""), 8, `${theme} ${width}: 8 px corners`);
      }
    }
    // The h1 breakpoint is exact: 28 px at 560, 32 px at 561.
    const at = (width: number): number =>
      px(effectiveCss(pages.style, element("h1", { parent: shell() }), { width, theme: "light" }).get("font-size") ?? "");
    assert.equal(at(560), 28, "28 px at 560");
    assert.equal(at(561), 32, "32 px at 561");
  });

  it("matches an outlined Add link with an ordinary secondary button and keeps every action pair", async () => {
    const pages = await served();
    const markup = anchorWithClass(pages.clientDetail, "action-secondary");
    const linkParent = shell(element("p", { parent: shell() }));
    const link = anchor(markup, linkParent);
    const button = element("button", { classes: ["action-secondary"], attrs: { type: "button" }, parent: linkParent });
    const properties = ["background-color", "color", "border-top-color", "border-top-width", "border-top-style", "border-radius", "padding-top", "padding-right", "padding-bottom", "padding-left", "font-weight", "font-family", "font-size", "text-align"];
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const map = themeTokens(pages.style, theme);
        const linkCss = effectiveCss(pages.style, element("a", { classes: ["action-secondary"], attrs: { href: link.attrs["href"] ?? "" }, states: ["link"], parent: link.parent }), options);
        const buttonCss = effectiveCss(pages.style, button, options);
        for (const property of properties) {
          assert.equal(linkCss.get(property), buttonCss.get(property), `${theme} ${width}: the link and button agree on ${property}`);
        }
        assert.equal(buttonCss.get("background-color"), map.get("--surface"), `${theme} ${width}: secondary fill`);
        assert.equal(buttonCss.get("color"), map.get("--text"), `${theme} ${width}: secondary text`);
        assert.equal(px((buttonCss.get("border-radius") ?? "").split(/\s+/)[0] ?? ""), 8, `${theme} ${width}: 8 px corners`);
        // The resting, hover and focus states of all three variants, link and
        // button, each keep their own pair and never take a prose underline.
        const variants: Array<[string, string, string]> = [
          ["action-primary", "--on-accent", "--accent"],
          ["action-secondary", "--text", "--surface"],
          ["action-danger", "--danger-text", "--danger-bg"],
        ];
        for (const [name, foreground, background] of variants) {
          for (const state of ["link", "visited", "hover"]) {
            const one = element("a", { classes: [name, "ui-link"], attrs: { href: "/x" }, states: state === "link" ? ["link"] : [state === "visited" ? "visited" : "link", state], parent: link.parent });
            const css = effectiveCss(pages.style, one, options);
            assert.equal(css.get("text-decoration-line") ?? css.get("text-decoration"), "none", `${name} ${state}: no prose underline`);
            const painted = css.get("background-color") ?? "";
            const text = css.get("color") ?? "";
            assert.ok(contrast(text, painted) >= 4.5, `${name} ${state} ${theme} ${width}: its own pair contrasts`);
          }
          for (const state of ["focus-visible"]) {
            const focused = element("button", { classes: [name], states: [state], parent: link.parent });
            const css = effectiveCss(pages.style, focused, options);
            assert.match(css.get("outline") ?? "", /^3px solid #[0-9a-f]{6}$/, `${name}: a 3 px focus outline`);
            assert.equal(px(css.get("outline-offset") ?? ""), 2, `${name}: 2 px offset`);
            assert.ok(contrast(textColour(pages.style, focused, options), paintedBackground(pages.style, focused, options)) >= 4.5, `${name}: focus label contrast`);
          }
        }
        // Primary touch actions keep a 44x44 target; other targets 24x24.
        const primary = effectiveCss(pages.style, element("a", { classes: ["action-primary", "ui-link"], states: ["link"], parent: link.parent }), options);
        assert.ok(px(primary.get("min-width") ?? "") >= 44 && px(primary.get("min-height") ?? "") >= 44, `${theme} ${width}: primary touch target`);
        assert.ok(px(buttonCss.get("min-width") ?? "") >= 24 && px(buttonCss.get("min-height") ?? "") >= 24, `${theme} ${width}: ordinary target`);
      }
    }
  });

  it("exempts actions from the structural underline while keeping their fill and outline", async () => {
    const pages = await served();
    // The structural hover and focus underline names the class directly and
    // excludes every action variant from that rule, so an action anchor that
    // also carries the structural class keeps its own hover fill and its focus
    // outline and never acquires prose underlining.
    const scoped = parseRules(pages.style).filter((one) => one.selectors.some((selector) => selector.includes(":hover") && selector.includes(".ui-link")));
    assert.ok(scoped.length >= 1, "the structural hover rule is emitted");
    for (const one of scoped) {
      for (const selector of one.selectors) {
        for (const variant of [".action-primary", ".action-secondary", ".action-danger"]) {
          assert.ok(selector.includes(`:where(:not(${variant}))`), `the structural hover rule excludes ${variant}: ${selector}`);
        }
      }
    }
    // The actual Add anchor a served list offers is an action link: it carries
    // both classes, and in every state it resolves to its own pair with no
    // prose underline and the shared 3 px focus outline 2 px off.
    const markup = anchorWithClass(pages.clientDetail, "action-secondary");
    const add = anchor(markup, shell(element("p", { parent: shell() })));
    assert.ok(add.classes.includes("ui-link"), "the Add anchor carries the structural class");
    assert.ok(/\bhref="/.test(markup), "the Add anchor keeps its destination");
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const map = themeTokens(pages.style, theme);
        const resting = element("a", { classes: add.classes, attrs: add.attrs, states: ["link"], parent: add.parent });
        const restingCss = effectiveCss(pages.style, resting, options);
        assert.equal(decorationOf(pages.style, resting, options), "none", `${theme} ${width}: the Add anchor rests unlined`);
        assert.equal(restingCss.get("background-color"), map.get("--surface"), `${theme} ${width}: the Add anchor rests on the surface`);
        const hovered = element("a", { classes: add.classes, attrs: add.attrs, states: ["link", "hover"], parent: add.parent });
        assert.equal(decorationOf(pages.style, hovered, options), "none", `${theme} ${width}: a hovered Add anchor takes no prose underline`);
        assert.equal(effectiveCss(pages.style, hovered, options).get("background-color"), map.get("--surface-muted"), `${theme} ${width}: a hovered Add anchor keeps its own fill`);
        const focused = element("a", { classes: add.classes, attrs: add.attrs, states: ["link", "focus-visible"], parent: add.parent });
        const focusedCss = effectiveCss(pages.style, focused, options);
        assert.equal(decorationOf(pages.style, focused, options), "none", `${theme} ${width}: a focused Add anchor takes no prose underline`);
        assert.match(focusedCss.get("outline") ?? "", /^3px solid #[0-9a-f]{6}$/, `${theme} ${width}: a focused Add anchor keeps the 3 px outline`);
        assert.equal(px(focusedCss.get("outline-offset") ?? ""), 2, `${theme} ${width}: 2 px offset`);
        const visited = element("a", { classes: add.classes, attrs: add.attrs, states: ["visited"], parent: add.parent });
        assert.equal(decorationOf(pages.style, visited, options), "none", `${theme} ${width}: a visited Add anchor takes no prose underline`);
        assert.equal(effectiveCss(pages.style, visited, options).get("color"), map.get("--text"), `${theme} ${width}: the visited Add keeps its text pair`);
        // The filled Add task anchor and the danger archive submit are exempt too.
        // The filled primary action as an anchor, in the classes the shared
        // `primaryAction` renderer gives it.
        const addTask = element("a", {
          classes: ["action-primary", "ui-link"],
          attrs: { href: "/new" },
          states: ["link"],
          parent: shell(element("p", { classes: ["primary-action"], parent: shell() })),
        });
        const hoveredPrimary = element("a", { classes: addTask.classes, attrs: addTask.attrs, states: ["link", "hover"], parent: addTask.parent });
        assert.equal(decorationOf(pages.style, hoveredPrimary, options), "none", `${theme} ${width}: a hovered primary Add takes no prose underline`);
        assert.equal(effectiveCss(pages.style, hoveredPrimary, options).get("background-color"), map.get("--surface-muted"), `${theme} ${width}: a hovered primary Add keeps its fill`);
        const danger = element("a", { classes: ["action-danger", "ui-link"], attrs: { href: "/x" }, states: ["link", "focus-visible"], parent: add.parent });
        assert.equal(decorationOf(pages.style, danger, options), "none", `${theme} ${width}: a focused danger action takes no prose underline`);
        assert.match(effectiveCss(pages.style, danger, options).get("outline") ?? "", /^3px solid #[0-9a-f]{6}$/, `${theme} ${width}: a danger action keeps its outline`);
      }
    }
  });

  it("keeps the structural decision at the caller for every anchor helper", async () => {
    const pages = await served();
    const html = readFileSync(new URL("../src/html.ts", import.meta.url), "utf8");
    // Each helper that can emit the structural class takes the caller's own
    // decision as a required argument: no parameter is defaulted, so a caller
    // that supplies only a destination and a label cannot inherit a class the
    // helper chose for it. The two-argument prose renderer is the one place a
    // decoration is absent by default.
    assert.match(
      html,
      /export function secondaryLink\(href: string, label: string, structural: boolean\): string \{\s*return link\(href, label, structural \? `\$\{SECONDARY_ACTION\} ui-link` : SECONDARY_ACTION\);\s*\}/,
      "the secondary anchor forwards the caller's structural decision to the one renderer",
    );
    assert.match(
      html,
      /export function secondaryAction\(href: string, label: string, structural: boolean\): string \{\s*return `<p>\$\{secondaryLink\(href, label, structural\)\}<\/p>`;\s*\}/,
      "the paragraph form takes the same required decision",
    );
    // The action renderer appends no class of its own either: its callers pass
    // the complete class, so an action that is not structural can omit it.
    assert.match(
      html,
      /export function actionLink\(fixedClass: string, href: string, label: string\): string \{\s*return link\(href, label, fixedClass\);\s*\}/,
      "the action renderer forwards the caller's whole class to the one renderer",
    );
    assert.equal(actionLink("action-secondary", "/x", "Y"), '<a href="/x" class="action-secondary">Y</a>');
    for (const name of ["secondaryLink", "secondaryAction", "actionLink", "meetingLink"]) {
      const source = name === "meetingLink" ? readFileSync(new URL("../src/transcript-import-pages.ts", import.meta.url), "utf8") : html;
      const signature = new RegExp(`function ${name}\\(([^)]*)\\)`).exec(source)?.[1] ?? "";
      assert.doesNotMatch(signature, /=|\?:/, `${name} defaults no caller decision: ${signature}`);
    }
    // The same helper emits no structural class when the caller says so, so the
    // class is the caller's byte and never the helper's.
    assert.equal(secondaryLink("/due", "Add task", false), '<a href="/due" class="action-secondary">Add task</a>');
    assert.equal(secondaryLink("/due", "Add task", true), '<a href="/due" class="action-secondary ui-link">Add task</a>');
    // Every direct anchor left in the templates needs an attribute or richer
    // content the one renderer cannot carry; this list is exact, so a new
    // hand-built anchor anywhere in the application fails here until it is
    // either routed through the renderer or listed with its reason.
    assert.deepEqual(directAnchors(), EXPECTED_DIRECT_ANCHORS, "only rich or attributed anchors keep direct markup");
    // A direct anchor that is structural states the class itself.
    for (const { file, markup } of directAnchors()) {
      if (markup.includes("skip-link") || markup.includes("${cls}")) continue;
      assert.match(markup, /ui-link/, `${file} states the structural class on its own direct anchor: ${markup}`);
    }
    assert.ok(pages.home.length > 0);
  });

  it("renders plain page navigation through the shared structural-link renderer", async () => {
    const pages = await served();
    // The shared renderer's output is the exact markup of a plain navigation
    // destination: one escaped anchor with the one structural class.
    const rendered = uiLink("/", "Home");
    assert.equal(rendered, '<a href="/" class="ui-link">Home</a>', "the renderer emits one escaped structural anchor");
    // A create page's plain Home/Cancel pair is exactly the renderer's output,
    // not a second copy of the anchor markup. The client and engagement cards
    // now end on their own footer Cancel link, so the plain pair is read on the
    // unchanged task edit page.
    const nav = /<nav>([\s\S]*?)<\/nav>/.exec(pages.taskEdit)?.[1] ?? "";
    assert.ok(nav.includes(rendered), "the served plain nav carries the renderer's Home anchor");
    assert.equal((nav.match(/<a [^>]*>(?=[^<]|<\/a>)/g) ?? []).length, 2, "the plain nav carries exactly its Home and Cancel pair");
    for (const tag of nav.match(/<a href="[^"]+" class="ui-link">/g) ?? []) {
      assert.match(tag, /^<a href="[^"]+" class="ui-link">$/, `a plain nav anchor is the renderer's output: ${tag}`);
    }
    assert.equal((nav.match(/<a [^>]*>/g) ?? []).length, 2, "the plain nav carries no other anchor");
    // The wordmark and the New… menu entries are plain destinations too.
    assert.ok(pages.clientCreate.includes('<span>DevMesh<small>Client operations</small></span>'), "the two-line brand names the product in visible text");
    assert.ok(pages.clientCreate.includes(`<li>${uiLink("/clients/new", "Client")}</li>`), "a New menu entry is rendered by the shared helper");
    // An anchor that needs an extra attribute or richer content keeps its
    // direct markup: the pager states `rel`, the primary nav states
    // `aria-current`, and a dated meeting link carries a `time` element.
    // A primary destination carries a decorative icon before its text, so every
    // nav anchor keeps its direct markup; the visible label is still the name.
    assert.match(
      pages.clientCreate,
      /<li><a href="\/search" class="ui-link"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">[\s\S]*?<\/svg><span>Search<\/span><\/a><\/li>/,
      "a primary nav anchor carries its decorative icon and its visible name",
    );
    assert.match(
      pages.clientCreate,
      /<li><a href="\/clients" aria-current="page" class="ui-link"><svg class="ico"[\s\S]*?<\/svg><span>Clients<\/span><\/a><\/li>/,
      "the current primary nav anchor keeps its current marker",
    );
    const pager = readFileSync(new URL("../src/transcript-source-pages.ts", import.meta.url), "utf8");
    assert.match(pager, /<a rel="prev" href="\$\{escapeHtml\(sourcePageHref/, "the pager keeps its direct markup for the rel attribute");
    assert.match(pager, /<a rel="next" href="\$\{escapeHtml\(href\)\}" class="ui-link">Next<\/a>/, "the placeholder pager keeps its direct markup");
    const importPages = readFileSync(new URL("../src/transcript-import-pages.ts", import.meta.url), "utf8");
    assert.match(importPages, /\$\{cls\}>` \+\s*`\$\{timeElement\(day\)\} — /, "a dated meeting link keeps its richer content");
  });

  it("marks every structural anchor at its render site and leaves prose classless", async () => {
    const pages = await served();
    const html = readFileSync(new URL("../src/html.ts", import.meta.url), "utf8");
    const layout = readFileSync(new URL("../src/layout.ts", import.meta.url), "utf8");
    const hierarchy = readFileSync(new URL("../src/hierarchy-pages.ts", import.meta.url), "utf8");
    const source = readFileSync(new URL("../src/transcript-source-pages.ts", import.meta.url), "utf8");
    const work = readFileSync(new URL("../src/work-pages.ts", import.meta.url), "utf8");
    const importer = readFileSync(new URL("../src/transcript-import-pages.ts", import.meta.url), "utf8");
    // The shared renderer emits one escaped structural anchor, and every plain
    // anchor this suite serves comes from it.
    assert.equal(uiLink("/x?a=1&b=2", "A <b>"), '<a href="/x?a=1&amp;b=2" class="ui-link">A &lt;b&gt;</a>');
    // The shell's skip link and the record summary's Edit action carry the class.
    assert.ok(pages.clientCreate.includes(`${link("#main", "Skip to main content", "skip-link ui-link")}`), "the skip link is structural");
    // The record header's Edit action is one outlined secondary anchor carrying
    // the family's glyph and its readable label, composed by the shared
    // renderer rather than page-local markup.
    assert.match(
      pages.taskDetail,
      /<a href="\/tasks\/[^"]+\/edit" class="action-secondary ui-link record-edit"><svg class="ico"[\s\S]*?<\/svg><span>Edit task<\/span><\/a>/,
      "the header Edit action carries its glyph and its family label",
    );
    // A hierarchy row's record anchor is byte-identical to the shared renderer:
    // no second copy of the anchor markup beside the badge.
    const projectAnchor = /<a href="(\/projects\/[^"]+)" class="ui-link">([^<]+)<\/a>/.exec(pages.clientDetail);
    assert.notEqual(projectAnchor, null, "a hierarchy row carries its record title");
    assert.ok(
      pages.clientDetail.includes(uiLink(projectAnchor![1], projectAnchor![2])),
      "a hierarchy row's anchor is byte-identical to the shared renderer",
    );
    assert.ok(!/class="ui-link">\$\{escapeHtml\(name\)\}/.test(hierarchy), "the hierarchy row builds no anchor of its own");
    // The passage permalink is a standalone next step, marked at its render
    // site, and it is the shared renderer's own output rather than a second
    // copy of the anchor markup: a fragment URL and a plain label only.
    assert.ok(
      !source.split("\n").some((line) => line.includes("passage-link") && line.includes("<a ")),
      "the passage permalink builds no anchor of its own",
    );
    assert.match(
      source,
      /link\(`\$\{linkHref\}#\$\{encodeURIComponent\(anchor\)\}`, "link to this passage", "passage-link ui-link"\)/,
      "the passage permalink passes its fragment URL, label and whole class to the renderer",
    );
    assert.equal(
      link("/m#p-1", "link to this passage", "passage-link ui-link"),
      '<a href="/m#p-1" class="passage-link ui-link">link to this passage</a>',
      "the renderer emits the permalink's one anchor",
    );
    // The transcript attachment sentence keeps a classless, underlined dated
    // link, while the import result's dated record title is marked.
    assert.match(importer, /meetingLink\(meeting\.id, meeting\.date, meeting\.title, true\)/, "the result's dated title is structural");
    assert.match(importer, /meetingLink\(scope\.meeting!\.id, scope\.meeting!\.date, scope\.meeting!\.title, false\)/, "the attachment sentence's link is classless");
    // An archived row's explanatory ancestor link stays prose.
    assert.match(pages.archived, /It is hidden through an archived ancestor: <a href="\/clients\/[^"]+">/, "the ancestor explanation stays classless");
    // The shared input rule carries the leading token, so a control is 24 px tall.
    assert.match(
      pages.style,
      /input,textarea,select\{width:100%;max-width:100%;min-height:24px;padding:var\(--space-2\);font-family:var\(--font-sans\);font-size:var\(--size-base\);line-height:var\(--line-height\);/,
      "the shared control rule sets the body leading",
    );
    // The engagement choices take the shared secondary action styling, from the
    // one renderer, not a bare title link.
    assert.match(pages.createChooser, /<a href="\/engagements\/[^"]+\/tasks\/new" class="action-secondary ui-link">/, "an engagement choice takes the secondary action styling");
    const chooser = readFileSync(new URL("../src/create-start-pages.ts", import.meta.url), "utf8");
    assert.match(chooser, /secondaryLink\(/, "the engagement choices come from the shared secondary renderer");
    assert.ok(work.length > 0);
    assert.ok(html.includes("export function secondaryLink("), "one secondary renderer backs both its forms");
  });

  it("routes every plain anchor through the shared renderer, whatever its template", async () => {
    // The finding this closes: a hand-written anchor for a plain, one-label
    // destination is a second copy of markup the repository already renders.
    // The check is exhaustive by construction rather than by a list of known
    // offenders: every template file is read, every `href="…"` it builds is
    // found, and each one must either be produced by `link()` (whose own
    // construction lives in src/html.ts, the one renderer) or be listed in the
    // exact set of anchors that genuinely need an extra attribute or richer
    // content. A new hand-written plain anchor anywhere fails here.
    const files = readdirSync(new URL("../src", import.meta.url))
      .filter((entry) => entry.endsWith(".ts") && entry !== "html.ts")
      .sort();
    const plain = files.filter((file) => {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      return text.includes('<a ');
    });
    // The anchors that keep direct markup, each for a reason the renderer
    // cannot carry: `aria-current` (a nav's current destination), `rel` (the
    // passage pager), a `time` element (a dated meeting link) or a caller-chosen
    // optional class. Nothing else stays direct.
    const DIRECT_REASONS: Record<string, string> = {
      "kanban-pages.ts": "aria-current",
      "layout.ts": "aria-current",
      "transcript-import-pages.ts": "time element",
      "transcript-source-pages.ts": "rel",
    };
    assert.deepEqual(plain, Object.keys(DIRECT_REASONS).sort(), "every template's remaining direct anchor is the listed attributed one");
    const shell = readFileSync(new URL("../src/layout.ts", import.meta.url), "utf8");
    assert.ok(
      shell.includes('link("#main", "Skip to main content", "skip-link ui-link")'),
      "the shell's skip link is the shared renderer's output, not a hand-written anchor",
    );
    assert.ok(!shell.includes('<a class="skip-link'), "the shell no longer hand-writes the skip link");
    const style = readFileSync(new URL("../src/ui-style.ts", import.meta.url), "utf8");
    assert.ok(!style.includes("<a "), "the stylesheet embeds no anchor markup");

    const pages = await served();
    // The rendered documents agree: the skip link a reader gets is exactly the
    // renderer's escaped anchor with the caller's class.
    const rendered = link("#main", "Skip to main content", "skip-link ui-link");
    assert.equal(rendered, '<a href="#main" class="skip-link ui-link">Skip to main content</a>');
    for (const [name, document] of Object.entries(pages)) {
      if (typeof document !== "string" || name === "style" || name === "ownStyle") continue;
      assert.ok(document.includes(rendered), `${name} carries the renderer's skip link`);
      assert.ok(!/href="#main"/.test(document) || document.includes(rendered), `${name} carries no second skip-link markup`);
    }
    // Every page this suite serves carries exactly one skip link, and it is the
    // renderer's: no template copies the anchor anywhere else.
    const skips = [...(pages.clientCreate.matchAll(/<a [^>]*href="#main"[^>]*>[^<]*<\/a>/g) ?? [])];
    assert.equal(skips.length, 1, "the shell emits exactly one skip link");
    assert.equal(skips[0]![0], rendered, "the skip link is the renderer's own anchor");
  });

  it("marks standalone record-name fields and page navigation at every caller", async () => {
    const pages = await served();
    // A standalone record-name field on a hierarchy summary is navigation, so
    // it is marked where the field is built — the same treatment the meeting
    // page's equivalent fields already had, whatever element holds the value.
    const summaryField = (document: string, label: string): string => {
      const found = new RegExp(`<dt>${label}</dt><dd>([\\s\\S]*?)</dd>`).exec(document)?.[1] ?? "";
      assert.notEqual(found, "", `the page states its ${label} fact`);
      return found;
    };
    // The client page's one board destination is the last entry of its jump
    // bar, marked as navigation where it is rendered.
    const jumpBar = /<nav class="client-jump" aria-label="Client sections">([\s\S]*?)<\/nav>/.exec(pages.clientDetail)?.[1] ?? "";
    assert.notEqual(jumpBar, "", "the client detail carries its labelled jump bar");
    // The board entry's glyph, label and arrow are one anchor: the link is the
    // structural `ui-link` itself, at the client's own board destination.
    const board = new ClientPage(pages.clientDetail).boardLink;
    assert.ok(board !== undefined, "the client detail carries one Client board link");
    assert.equal(board.label, "Client board");
    assert.match(board.href, /^\/clients\/[^/]+\/kanban$/, "the client board link links the client's board");
    assert.equal(board.before, 1, "a decorative graphic precedes the label");
    assert.equal(board.after, 1, "a decorative graphic follows the label");
    const boardAnchor = new Page(pages.clientDetail).links(undefined).filter((anchor) => visibleText(anchor) === "Client board");
    assert.equal(boardAnchor.length, 1, "exactly one Client board anchor");
    assert.match(boardAnchor[0].outer, /class="[^"]*ui-link[^"]*"/, "the client board link is marked");
    for (const [document, label, href] of [[pages.meetingDetail, "Project", "/projects/"]] as const) {
      const field = summaryField(document, label);
      if (!field.includes("<a ")) continue;
      // The class and the destination may sit in either attribute order.
      assert.match(field, /<a[^>]*>/, `the ${label} field links its record`);
      for (const tag of field.match(/<a[^>]*>/g) ?? []) {
        assert.match(tag, /class="[^"]*ui-link[^"]*"/, `the ${label} field's link is marked: ${tag}`);
        assert.match(tag, new RegExp(`${href}`), `the ${label} field links its record: ${tag}`);
      }
    }
    // A task's labelled parent paragraphs were moved to the shell's Location
    // breadcrumb and its summary facts, so no Identity paragraph is left
    // behind; the one marked navigation value is the summary's own Project
    // link, at the task's real project destination.
    const taskParent = /<section><h2>Identity<\/h2>([\s\S]*?)<\/section>/.exec(pages.taskDetail)?.[1] ?? "";
    assert.equal(taskParent, "", "a leaf record page has no Identity block");
    // The placed task's summary states its linked parents, each a plain link to
    // its record's own destination; Location keeps its own copy of the chain.
    assert.ok(
      readShell(pages.taskDetail).ancestry().some((entry) => entry.href.startsWith("/projects/")),
      "the task's Location project link is a real destination",
    );
    const taskRecord = readRecord(pages.taskDetail);
    assert.deepEqual(
      taskRecord.page.links(taskRecord.factsScope()).map((anchor) => anchor.href),
      [
        `/clients/${taskRecord.shell.ancestry()[0].href.split("/")[2]}`,
        `/engagements/${taskRecord.shell.ancestry()[1].href.split("/")[2]}`,
        `/projects/${taskRecord.shell.ancestry()[2].href.split("/")[2]}`,
      ],
      "the placed task's summary links its actual client, engagement and project in order",
    );
    assert.equal(taskRecord.fact("Project").text, taskRecord.shell.ancestry()[2].label, "the Project fact names the linked project");
    assert.match(boardAnchor[0].outer, /class="[^"]*ui-link[^"]*"/, "the client board link is marked");
    assert.equal(summaryField(pages.meetingDetail, "Project"), "No project", "an engagement-only meeting's Project fact states the missing project");
    // An anchor that stays prose stays classless: a row's ancestry link and a
    // paragraph sentence naming a record.
    const prose = /It is hidden through an archived ancestor: ([\s\S]*?)\./.exec(pages.archived)?.[1] ?? "";
    if (prose.includes("<a ")) assert.match(prose, /<a href="[^"]+">/, "the ancestry explanation stays classless");
    // The one renderer: `link` with a fixed class, `uiLink` as its structural
    // form, and `titleLink` forwarding to it — never a second construction.
    const html = readFileSync(new URL("../src/html.ts", import.meta.url), "utf8");
    const work = readFileSync(new URL("../src/work-pages.ts", import.meta.url), "utf8");
    assert.match(html, /export function link\(path: string, label: string, fixedClass = ""\)/, "one renderer takes an optional fixed class");
    // The plain entry point escapes its own label and delegates to the one
    // anchor constructor, which writes the destination, class and closing tag.
    assert.match(html, /return anchor\(path, fixedClass, escapeHtml\(label\)\);/, "the plain form delegates to the one constructor");
    assert.match(
      html,
      /function anchor\(path: string, fixedClass: string, content: string, extra = ""\): string \{/,
      "one anchor constructor exists, taking the caller's one extra escaped attribute",
    );
    assert.match(
      html,
      /return `<a href="\$\{escapeHtml\(path\)\}"\$\{cls\}\$\{extra\}>\$\{content\}<\/a>`/,
      "the constructor builds the one anchor",
    );
    assert.match(html, /export function uiLink\(path: string, label: string\): string \{\s*return link\(path, label, "ui-link"\);/, "uiLink is that renderer with the one class");
    assert.ok(!/`<a href="\$\{escapeHtml\(path\)\}">\$\{escapeHtml\(label\)\}<\/a>`/.test(work), "no second anchor construction in work-pages");
    assert.match(work, /export \{ link \};/, "work-pages re-exports the one renderer");
    assert.equal(uiLink("/x", "Y"), '<a href="/x" class="ui-link">Y</a>', "the structural form emits the one class");
    // A two-argument call stays the classless prose link.
    const proseLink = /function anchor\(path: string, fixedClass: string, content: string, extra = ""\): string \{\s*const cls = fixedClass === "" \? ""/.test(html);
    assert.ok(proseLink, "a two-argument call emits no class");
  });

  it("gives the pager one wrapping flex layout with a token gap", async () => {
    const pages = await served();
    const pager = rule(pages.style, ".pager");
    assert.equal(declaration(pager, "display"), "flex");
    assert.equal(declaration(pager, "flex-wrap"), "wrap");
    assert.equal(declaration(pager, "gap"), "var(--space-2)");
    // The measured pager and the real pager keep the same children: the
    // renderer states the two relations and the two visible counts once, and
    // the measured copy only substitutes the longest placeholder. Both are
    // checked through the served page's own reader instead of its markup.
    // A served middle page's pager, read through the transcript reader: its
    // Previous link, its two counts and its Next link, in that order.
    // A served middle page's pager, read through the transcript reader: its
    // Previous link, its two counts and its Next link, in that order.
    const middle = readTranscript(pages.passagesSecond);
    const servedPager = middle.pager();
    assert.notEqual(servedPager, undefined, "the middle page states its pager");
    const parts = middle.pagerParts();
    assert.equal(parts.length, 4, "the pager shows exactly its Previous, two counts and Next");
    assert.equal(parts[0], "Previous", "the pager opens with Previous");
    assert.match(parts[1] ?? "", /^Page \d+ of \d+$/, "the pager then states its page count");
    assert.match(parts[2] ?? "", /^Rows \d+–\d+ of \d+$/, "the pager then states its row range");
    assert.equal(parts[3], "Next", "the pager closes with Next");
    assert.equal(servedPager!.previous!.label, "Previous", "Previous is a link, not plain words");
    assert.equal(servedPager!.next!.label, "Next", "Next is a link, not plain words");
    // Both relations reach the same source's own pages on the served origin.
    const base = readRecord(pages.meetingSources).sourceNamed("Pasted text").passages;
    const origin = "http://synthetic.test";
    assert.equal(new URL(servedPager!.previous!.href, new URL(base, origin)).pathname, base, "Previous names the base passages URL");
    assert.equal(new URL(servedPager!.next!.href, new URL(base, origin)).pathname, `${base}/page/3`, "Next names the following page");
  });

  it("keeps structural links unlined and prose links underlined", async () => {
    const pages = await served();
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const options = { width, theme } as const;
        const row = element("li", { classes: ["row"], parent: element("ul", { classes: ["rows"], parent: shell() }) });
        const title = element("a", { classes: ["ui-link"], attrs: { href: "/tasks/x" }, states: ["link"], first: true, parent: row });
        assert.equal(effectiveCss(pages.style, title, options).get("text-decoration-line") ?? effectiveCss(pages.style, title, options).get("text-decoration"), "none", `${theme} ${width}: a row title has no resting underline`);
        const nav = element("a", { classes: ["ui-link"], attrs: { href: "/tasks" }, states: ["link"], parent: element("nav", { classes: ["primary-nav"], parent: shell() }) });
        assert.equal(effectiveCss(pages.style, nav, options).get("text-decoration-line") ?? effectiveCss(pages.style, nav, options).get("text-decoration"), "none", `${theme} ${width}: navigation has no resting underline`);
        // The hover state offers a visible treatment.
        const hovered = element("a", { classes: ["ui-link"], attrs: { href: "/tasks/x" }, states: ["hover"], first: true, parent: row });
        assert.equal(effectiveCss(pages.style, hovered, options).get("text-decoration-line") ?? effectiveCss(pages.style, hovered, options).get("text-decoration"), "underline", `${theme} ${width}: a row title underlines on hover`);
        // An inline prose link keeps its underline, as an inherited archive notice does.
        const prose = element("a", { attrs: { href: "/clients/c" }, states: ["link"], parent: element("p", { parent: element("div", { classes: ["archive-notice"], parent: shell() }) }) });
        assert.equal(effectiveCss(pages.style, prose, options).get("text-decoration-line") ?? effectiveCss(pages.style, prose, options).get("text-decoration"), "underline", `${theme} ${width}: an inline prose link stays underlined`);
        // Dates and counts take tabular numerals; a collection row may exceed the measure.
        const date = element("time", { attrs: { datetime: "2026-06-30" }, parent: row });
        assert.equal(effectiveCss(pages.style, date, options).get("font-variant-numeric"), "tabular-nums", `${theme} ${width}: dates use tabular numerals`);
        // A count stated in ordinary text — a tally in a paragraph or a list
        // item with no numeric element of its own — inherits tabular numerals
        // from the shared ancestor, so the figures line up wherever they read.
        assert.equal(
          effectiveCss(pages.style, element("body"), options).get("font-variant-numeric"),
          "tabular-nums",
          `${theme} ${width}: the body sets tabular numerals for inherited counts`,
        );
        assert.equal(effectiveCss(pages.style, row, options).get("max-width"), undefined, `${theme} ${width}: a row is not measured`);
        // Panels take a solid surface with a 1 px decorative divider and 16 px padding.
        const panel = effectiveCss(pages.style, element("div", { classes: ["summary"], parent: shell() }), options);
        assert.equal(panel.get("background-color"), themeTokens(pages.style, theme).get("--surface"), `${theme} ${width}: a panel is a solid surface`);
        assert.equal(px(panel.get("padding-top") ?? ""), 16, `${theme} ${width}: 16 px panel padding`);
        assert.equal(px((panel.get("border-radius") ?? "").split(/\s+/)[0] ?? ""), 12, `${theme} ${width}: 12 px panel corners`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The Tasks document's two link roles, measured on its own markup
// ---------------------------------------------------------------------------

/**
 * The Tasks document restores two link roles on the same row and card. The task
 * title is the row's primary record: theme ink in both visit states, heavier in
 * the List; its resting decoration stays absent and the shared anchor supplies
 * the hover underline and the focus ring. The client name is a secondary
 * reference: quieter ink at rest, and the ordinary anchor's own resting
 * underline and visible keyboard focus. Both are read here from the anchors the
 * served document actually emits, at both widths and in both themes.
 */
describe("grouped-form-style: the Tasks document's task title and client links", () => {
  it("keeps the List title primary and the client a separate resting link at both widths", async () => {
    const pages = await served();
    const document = new Page(pages.tasksList);
    // The row the served List draws, found by its stored id rather than by its
    // markup, and read inside its own Title and Client values.
    const row = document.withAttr("data-row").find((one) => attrOf(one, "data-record-id") !== "");
    assert.ok(row !== undefined, "the served List draws a task row");
    const recordId = attrOf(row, "data-record-id");
    const valueWithin = (label: string): string =>
      document.within(row, "data-field-value").find((one) => attrOf(one, "data-field-value") === label) !== undefined
        ? label
        : assert.fail(`the row carries a ${label} value`);
    assert.equal(valueWithin("Title"), "Title");
    assert.equal(valueWithin("Client"), "Client");
    // The anchors inside the row's own Title and Client values, read in the
    // served document's List panel.
    const inPanel = async (view: BrowserPage, label: string): Promise<Locator> => {
      const scope = view.locator(`[data-panel="task-list"]`);
      const value = scope.locator(`[data-record-id="${recordId}"] [data-field-value="${label}"]`);
      const anchor = value.locator("a");
      assert.equal(await anchor.count(), 1, `${label} carries one anchor`);
      return anchor.first();
    };
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const at = `${theme} ${width}`;
        await browserFixture.withPage({ html: pages.tasksList }, { width, theme }, async (view) => {
          const tokens = await computedTokens(view, ["--text", "--muted", "--focus"]);
          const text = tokens.colors["--text"] ?? "";
          const muted = tokens.colors["--muted"] ?? "";
          const focus = tokens.colors["--focus"] ?? "";
          const title = await inPanel(view, "Title");
          const client = await inPanel(view, "Client");
          // The title is the primary record in either visit state, at both widths.
          const titleRest = await restingStyle(view, title, ["color", "font-weight", "text-decoration-line"]);
          assert.ok(sameComputedColor(titleRest["color"] ?? "", text), `${at}: the List title reads in theme ink`);
          assert.equal(titleRest["font-weight"], "650", `${at}: the List title is weighted 650`);
          // Read the decoration line: the browser's `text-decoration` shorthand
          // always serializes its style and colour beside the line, so only the
          // line says whether the title carries a resting underline.
          assert.equal(titleRest["text-decoration-line"], "none", `${at}: the List title keeps the structural resting treatment`);
          const titleHover = await hoverStyle(view, title, ["text-decoration-line"]);
          assert.equal(titleHover["text-decoration-line"], "underline", `${at}: the List title underlines on hover`);
          // The client is the secondary reference: quieter ink, underlined at
          // rest through the ordinary anchor, and focused with the shared ring.
          const clientRest = await restingStyle(view, client, ["color", "text-decoration-line"]);
          assert.ok(sameComputedColor(clientRest["color"] ?? "", muted), `${at}: the client name reads in muted ink`);
          assert.equal(clientRest["text-decoration-line"], "underline", `${at}: the client name is underlined before interaction`);
          const clientFocus = await focusedStyle(
            view,
            client,
            ["outline-style", "outline-width", "outline-color", "text-decoration-line"],
            `${at} client`,
          );
          assert.equal(clientFocus["outline-style"], "solid", `${at}: the client link shows the shared focus outline`);
          assert.equal(computedPixel(clientFocus["outline-width"] ?? "", `${at} client outline`), 3,
            `${at}: the client ring keeps its 3 px width`);
          assert.ok(sameComputedColor(clientFocus["outline-color"] ?? "", focus),
            `${at}: the client ring paints the focus token`);
          assert.equal(clientFocus["text-decoration-line"], "underline", `${at}: the client link stays underlined on focus`);
        });
        // The visited state on its own disposable page, with the link and
        // visited rules exchanged so the real anchors take the visited ink.
        await browserFixture.withPage({ html: pages.tasksList }, { width, theme }, async (visit) => {
          await swapLinkAndVisited(visit);
          const tokens = await computedTokens(visit, ["--text", "--muted"]);
          const title = await inPanel(visit, "Title");
          const client = await inPanel(visit, "Client");
          const titleVisited = await restingStyle(visit, title, ["color", "font-weight", "text-decoration-line"]);
          assert.ok(sameComputedColor(titleVisited["color"] ?? "", tokens.colors["--text"] ?? ""),
            `${at}: a visited List title keeps theme ink`);
          assert.equal(titleVisited["font-weight"], "650", `${at}: a visited List title stays weighted 650`);
          assert.equal(titleVisited["text-decoration-line"], "none", `${at}: a visited List title keeps no resting underline`);
          const clientVisited = await restingStyle(visit, client, ["color", "text-decoration-line"]);
          assert.ok(sameComputedColor(clientVisited["color"] ?? "", tokens.colors["--muted"] ?? ""),
            `${at}: a visited client reads in muted ink`);
          assert.equal(clientVisited["text-decoration-line"], "underline",
            `${at}: a visited client stays underlined at rest`);
        });
      }
    }
    // Every List row the served document draws keeps the same two link roles,
    // measured in the browser on the anchors themselves rather than on any
    // class name: each title stays in theme ink at 650 with no resting
    // underline and underlines on hover, each client stays muted and underlined
    // at rest and takes the shared focus ring, and the two never read alike.
    const list = readCollection(pages.tasksList, "tasks");
    const records = list.rows.map((one) => one.id);
    assert.ok(records.length > 0, "the served List draws task rows");
    for (const theme of THEMES) {
      await browserFixture.withPage({ html: pages.tasksList }, { width: 1366, theme }, async (view) => {
        const tokens = await computedTokens(view, ["--text", "--muted", "--focus"]);
        const text = tokens.colors["--text"] ?? "";
        const muted = tokens.colors["--muted"] ?? "";
        const focus = tokens.colors["--focus"] ?? "";
        for (const recordId of records) {
          const at = `${theme} ${recordId}`;
          const scope = view.locator(`[data-panel="task-list"]`);
          const title = scope.locator(`[data-record-id="${recordId}"] [data-field-value="Title"] a`).first();
          const client = scope.locator(`[data-record-id="${recordId}"] [data-field-value="Client"] a`).first();
          assert.equal(await title.count(), 1, `${at}: the row draws one title link`);
          assert.equal(await client.count(), 1, `${at}: the row draws one client link`);
          const titleReading = await restingStyle(view, title, ["color", "font-weight", "text-decoration-line"]);
          assert.ok(sameComputedColor(titleReading["color"] ?? "", text), `${at}: the title reads in theme ink`);
          assert.equal(titleReading["font-weight"], "650", `${at}: the title is weighted 650`);
          assert.equal(titleReading["text-decoration-line"], "none", `${at}: the title keeps no resting underline`);
          const hovered = await hoverStyle(view, title, ["text-decoration-line"]);
          assert.equal(hovered["text-decoration-line"], "underline", `${at}: the title underlines on hover`);
          const clientReading = await restingStyle(view, client, ["color", "text-decoration-line"]);
          assert.ok(sameComputedColor(clientReading["color"] ?? "", muted), `${at}: the client reads in muted ink`);
          assert.equal(clientReading["text-decoration-line"], "underline",
            `${at}: the client is underlined at rest`);
          assert.notEqual(clientReading["color"], titleReading["color"],
            `${at}: the client and title are told apart by ink`);
          const focused = await focusedStyle(view, client, ["outline-style", "outline-width", "outline-color"], `${at} client`);
          assert.equal(focused["outline-style"], "solid", `${at}: the client link shows the shared focus outline`);
          assert.ok(sameComputedColor(focused["outline-color"] ?? "", focus),
            `${at}: the client ring paints the focus token`);
          const titleFocused = await focusedStyle(view, title, ["outline-style", "outline-width"], `${at} title`);
          assert.equal(titleFocused["outline-style"], "solid", `${at}: the title link shows the shared focus ring`);
          assert.equal(titleFocused["outline-width"], "3px", `${at}: the title ring keeps its 3 px width`);
        }
      });
    }
  });
});
