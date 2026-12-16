/**
 * One lazy, file-scoped headless Chromium fixture for live routes and emitted
 * documents, plus a computed-style reader that returns the browser's own
 * strings.
 *
 * Creating a fixture never launches a browser: the first `withPage` call does,
 * and the file's `after` hook closes the browser that actually launched. Every
 * page runs in a fresh context that is closed in `finally`, including after a
 * navigation or assertion failure. A live route is owned by its caller; an
 * emitted document owns its temporary store, listener and directory and releases
 * all three even when setup or the callback fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { chromium, type Browser, type Locator, type Page as PlaywrightPage } from "playwright-core";
import { PAGE_HEADERS } from "../src/html.ts";
import { appRoutes, startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";

/** The two colour schemes every style observation is made in. */
export type Theme = "light" | "dark";

/** The fixed viewport height every browser observation uses. */
export const VIEWPORT_HEIGHT = 900;

/** The Playwright page a callback may drive and measure. */
export type BrowserPage = PlaywrightPage;

/** A live application route under the caller's ownership. */
export interface LiveSource {
  readonly origin: string;
  readonly path: string;
}

/** An emitted document the fixture serves from its own temporary store. */
export interface EmittedSource {
  readonly html: string;
}

/** What the fixture navigates to: a caller's route or an emitted document. */
export type PageSource = LiveSource | EmittedSource;

/** One active stylesheet as the browser loaded it. */
export interface ObservedSheet {
  /** The stylesheet's pathname, or empty for an inline style block. */
  readonly path: string;
  /** The stylesheet's origin, or empty for an inline style block. */
  readonly origin: string;
  /** The number of rules the sheet carries. */
  readonly rules: number;
}

/** What the fixture observed after navigation and layout settled. */
export interface BrowserObservations {
  readonly sheets: readonly ObservedSheet[];
  readonly viewport: { readonly width: number; readonly height: number };
}

/** The viewport and colour scheme one page callback runs in. */
export interface PageOptions {
  readonly width: number;
  readonly theme: Theme;
}

/** The file-scoped browser fixture every consuming test file creates once. */
export interface BrowserFixture {
  withPage<T>(
    source: PageSource,
    options: PageOptions,
    callback: (page: BrowserPage, observations: BrowserObservations) => Promise<T> | T,
  ): Promise<T>;
}

/**
 * Launch the provided headless Chromium once: the environment's configured
 * executable when it names one, otherwise the browser the driver already finds
 * installed locally. A missing browser fails with the original diagnostic and
 * the installation command rather than downloading one, retrying with another
 * browser or skipping the check.
 */
export function launchChromium(): Promise<Browser> {
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? process.env.CHROMIUM_EXECUTABLE_PATH ?? "";
  const launching =
    configured === ""
      ? chromium.launch({ headless: true })
      : chromium.launch({ headless: true, executablePath: configured });
  return launching.catch((error: unknown) => {
    const diagnostic = error instanceof Error ? error.message : String(error);
    const hint = "npx playwright install chromium";
    const message = diagnostic.includes(hint)
      ? diagnostic
      : `${diagnostic}\nInstall Chromium with: ${hint}`;
    throw new Error(message, { cause: error });
  });
}

/**
 * Read one element's requested computed style properties through the browser's
 * own `getComputedStyle`, returning its actual strings unchanged: a zero width
 * stays `0px`, and colours keep the browser's serialization.
 */
export async function computedStyle(
  locator: Locator,
  properties: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const requested = [...properties];
  return await locator.evaluate((element, names) => {
    const style = getComputedStyle(element);
    const values: Record<string, string> = {};
    for (const name of names) values[name] = style.getPropertyValue(name);
    return values;
  }, requested);
}

/** Parse a browser-serialized pixel length, failing when it is not one. */
export function computedPixel(value: string, what: string): number {
  const match = /^(-?(?:\d+|\d*\.\d+))px$/.exec(value.trim());
  assert.ok(match !== null, `${what}: expected a pixel length, got ${JSON.stringify(value)}`);
  return Number(match[1]);
}

/** The four channels of a browser-serialized colour. */
interface ColourChannels {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
  readonly alpha: number;
}

/**
 * Parse the browser's normalized colour serialization (`rgb()`, `rgba()` or
 * `transparent`) into channels, so equivalent spellings compare by value while
 * raw readings keep their own text.
 */
function colourChannels(value: string): ColourChannels {
  const text = value.trim().toLowerCase();
  if (text === "transparent") return { red: 0, green: 0, blue: 0, alpha: 0 };
  const match =
    /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[,\s/]+([0-9.]+%?))?\s*\)$/.exec(text);
  if (match === null) throw new Error(`unsupported computed colour: ${JSON.stringify(value)}`);
  const alphaText = match[4];
  const alpha =
    alphaText === undefined
      ? 1
      : alphaText.endsWith("%")
        ? Number(alphaText.slice(0, -1)) / 100
        : Number(alphaText);
  return {
    red: Number(match[1]),
    green: Number(match[2]),
    blue: Number(match[3]),
    alpha,
  };
}

/** True when two browser-serialized colours name the same colour. */
export function sameComputedColor(first: string, second: string): boolean {
  const left = colourChannels(first);
  const right = colourChannels(second);
  return (
    left.red === right.red &&
    left.green === right.green &&
    left.blue === right.blue &&
    Math.abs(left.alpha - right.alpha) < 1e-6
  );
}

/** One colour's alpha channel, as the browser serialized it. */
export function computedColorAlpha(value: string): number {
  return colourChannels(value).alpha;
}

/** Serve one emitted document from a temporary store and listener the fixture owns. */
async function withEmittedDocument<T>(
  html: string,
  run: (origin: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "browser-styles-"));
  let store: Store | undefined;
  let server: StartedServer | undefined;
  try {
    store = await openStore(dir);
    server = await startServer({
      store,
      port: 0,
      routes: {
        ...appRoutes(store),
        // A raw Page without structured fields is sent as the exact document,
        // with the application's page headers, while the server's own
        // stylesheet endpoint stays available to same-origin links.
        home: {
          get: {
            method: "GET",
            render: () => ({ html, headers: PAGE_HEADERS }),
          },
        },
      },
    });
    return await run(server.origin);
  } finally {
    try {
      if (server !== undefined) await server.close();
    } finally {
      try {
        if (store !== undefined) await store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

/** The common navigation, stylesheet, font and scheme checks every page runs. */
async function observePage(
  page: BrowserPage,
  url: string,
  options: PageOptions,
): Promise<BrowserObservations> {
  const where = `${options.width}px ${options.theme} ${url}`;
  const response = await page.goto(url, { waitUntil: "load" });
  assert.ok(response !== null, `${where}: the live browser receives a response`);
  assert.equal(response!.status(), 200, `${where}: the page answers 200`);

  const sheets = await page.evaluate(() =>
    Array.from(document.styleSheets).map((sheet) => ({
      path: sheet.href === null ? "" : new URL(sheet.href).pathname,
      origin: sheet.href === null ? "" : new URL(sheet.href).origin,
      rules: sheet.cssRules.length,
    })),
  );
  const expectedOrigin = new URL(url).origin;
  const shared = sheets.find((sheet) => sheet.path === UI_STYLESHEET_PATH);
  assert.ok(shared !== undefined, `${where}: the page links the shared stylesheet at ${UI_STYLESHEET_PATH}`);
  assert.equal(shared!.origin, expectedOrigin, `${where}: the shared stylesheet is same-origin`);
  assert.ok(shared!.rules > 0, `${where}: the linked stylesheet carries rules`);

  // Settle layout and fonts, then confirm the live window really has the
  // requested viewport and colour scheme applied.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  const live = await page.evaluate((wanted) => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    requested: window.matchMedia(`(prefers-color-scheme: ${wanted})`).matches,
    opposite: window.matchMedia(`(prefers-color-scheme: ${wanted === "dark" ? "light" : "dark"})`).matches,
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
  }), options.theme);
  assert.equal(live.innerWidth, options.width, `${where}: the live window is ${options.width}px wide`);
  assert.equal(live.innerHeight, VIEWPORT_HEIGHT, `${where}: the live window is ${VIEWPORT_HEIGHT}px high`);
  assert.equal(live.requested, true, `${where}: the browser matches prefers-color-scheme: ${options.theme}`);
  assert.equal(live.opposite, false, `${where}: the browser does not match the other colour scheme`);
  assert.ok(
    live.colorScheme.split(/\s+/).includes(options.theme),
    `${where}: the document root applies color-scheme: ${options.theme}, got ${JSON.stringify(live.colorScheme)}`,
  );

  return {
    sheets,
    viewport: { width: live.innerWidth, height: live.innerHeight },
  };
}

/**
 * Create a file-scoped browser fixture. Call once at a consuming test file's
 * module scope: the first page use launches headless Chromium lazily, and the
 * registered `after` hook closes the browser that actually launched.
 */
/**
 * The one lazy browser this Node test-file process shares. Every fixture a
 * direct test or an imported page reader creates reuses this browser, while
 * each page still runs in its own fresh context. The single module-level hook
 * closes the browser that actually launched, however many fixtures exist.
 */
let sharedLaunching: Promise<Browser> | undefined;

/**
 * Close the one browser this file's process launched, once. The fixture's
 * `after` hook calls this when the Node test lifecycle ends, and a standalone
 * script that drives the fixture itself calls it when its own work is done so
 * the process exits without a second wait for the hook.
 */
export async function closeBrowser(): Promise<void> {
  const launching = sharedLaunching;
  sharedLaunching = undefined;
  if (launching === undefined) return;
  const launched = await launching.then(
    (browser) => browser,
    () => undefined,
  );
  if (launched !== undefined) await launched.close();
}

function sharedBrowser(): Promise<Browser> {
  if (sharedLaunching === undefined) {
    sharedLaunching = launchChromium();
    // A launch failure is reported by whichever caller awaits it; the tracked
    // promise stays handled even if that happens only at cleanup time.
    sharedLaunching.catch(() => undefined);
  }
  return sharedLaunching;
}

after(async () => {
  await closeBrowser();
});

export function browserStyles(): BrowserFixture {
  return {
    async withPage<T>(
      source: PageSource,
      options: PageOptions,
      callback: (page: BrowserPage, observations: BrowserObservations) => Promise<T> | T,
    ): Promise<T> {
      const routePath = "html" in source ? "/" : source.path;
      const run = async (origin: string): Promise<T> => {
        const url = new URL(routePath, origin).href;
        const where = `${options.width}px ${options.theme} ${url}`;
        const browser = await sharedBrowser();
        const context = await browser.newContext({
          viewport: { width: options.width, height: VIEWPORT_HEIGHT },
          colorScheme: options.theme,
        });
        try {
          const page = await context.newPage();
          const observations = await observePage(page, url, options);
          assert.ok(observations.sheets.some((sheet) => sheet.path === UI_STYLESHEET_PATH),
            `${where}: the page applies its shared stylesheet`);
          return await callback(page, observations);
        } finally {
          await context.close();
        }
      };
      if ("html" in source) return await withEmittedDocument(source.html, run);
      return await run(source.origin);
    },
  };
}

/**
 * Run one callback against a blank page in a fresh context of the shared
 * browser. A detached inspection reads a stylesheet supplied by its caller,
 * not a served page, so this page links no shared stylesheet and the served
 * page checks of `withPage` do not apply; the context is still closed in
 * `finally`.
 */
export async function withDetachedPage<T>(
  options: PageOptions,
  callback: (page: BrowserPage) => Promise<T> | T,
): Promise<T> {
  const browser = await sharedBrowser();
  const context = await browser.newContext({
    viewport: { width: options.width, height: VIEWPORT_HEIGHT },
    colorScheme: options.theme,
  });
  try {
    const page = await context.newPage();
    await page.setContent('<!doctype html><html lang="en"><head><title>inspect</title></head><body></body></html>');
    return await callback(page);
  } finally {
    await context.close();
  }
}

/** What one live page resolved its custom properties to. */
export interface ResolvedTokens {
  readonly colors: Readonly<Record<string, string>>;
  readonly lengths: Readonly<Record<string, number>>;
}

/**
 * Resolve custom properties through temporary browser probes in the document
 * root's scope, or in a supplied element's own scope. Each probe sets the
 * property as a colour or as a width, reads the browser's computed value and
 * is removed in `finally`, so no probe is ever left in the live document.
 */
export async function computedTokens(
  page: BrowserPage,
  names: readonly string[],
  scope?: Locator,
): Promise<ResolvedTokens> {
  // The document root is the default scope: a supplied element resolves the
  // tokens in its own inherited cascade instead.
  const host = scope ?? page.locator("html");
  const wanted = [...names];
  return await host.evaluate((element, list) => {
    const colors: Record<string, string> = {};
    const lengths: Record<string, number> = {};
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;left:-9999px;top:-9999px;visibility:hidden";
    element.appendChild(probe);
    try {
      for (const name of list) {
        probe.style.color = "";
        probe.style.color = `var(${name})`;
        colors[name] = getComputedStyle(probe).color;
        probe.style.width = "";
        probe.style.width = `var(${name})`;
        const width = getComputedStyle(probe).width;
        const pixels = /^(-?(?:\d+|\d*\.\d+))px$/.exec(width.trim());
        if (pixels !== null) lengths[name] = Number(pixels[1]);
      }
    } finally {
      probe.remove();
    }
    return { colors, lengths };
  }, wanted);
}

/** True when a browser-serialized colour is fully opaque. */
export function isPaintedColor(value: string): boolean {
  return colourChannels(value).alpha === 1;
}

/** WCAG relative luminance of a browser-serialized colour. */
export function computedLuminance(value: string): number {
  const channels = colourChannels(value);
  const linear = [channels.red, channels.green, channels.blue].map((channel) => {
    const scaled = channel / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** WCAG contrast ratio between two browser-serialized colours. */
export function computedContrast(foreground: string, background: string): number {
  const lighter = Math.max(computedLuminance(foreground), computedLuminance(background));
  const darker = Math.min(computedLuminance(foreground), computedLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

/** Clear the pointer and any focused element so the next read is at rest. */
export async function clearInteraction(page: BrowserPage): Promise<void> {
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
}

/** Read one element's computed style with no pointer hover and no focus. */
export async function restingStyle(
  page: BrowserPage,
  locator: Locator,
  properties: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  await clearInteraction(page);
  return await computedStyle(locator, properties);
}

/** Read one element's computed style while Playwright's real pointer hovers it. */
export async function hoverStyle(
  page: BrowserPage,
  locator: Locator,
  properties: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  await clearInteraction(page);
  await locator.hover();
  const values = await computedStyle(locator, properties);
  await page.mouse.move(0, 0);
  return values;
}

/**
 * Reach an element with the keyboard alone and confirm it holds focus with
 * `:focus-visible`, reading its computed style while focused.
 */
export async function focusedStyle(
  page: BrowserPage,
  locator: Locator,
  properties: readonly string[],
  what: string,
): Promise<Readonly<Record<string, string>>> {
  await clearInteraction(page);
  const handle = await locator.elementHandle();
  assert.ok(handle !== null, `${what}: the element is in the document`);
  let reached = false;
  for (let presses = 0; presses < 500 && !reached; presses += 1) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate((element) => document.activeElement === element, handle);
  }
  assert.ok(reached, `${what}: keyboard Tab navigation reaches the element`);
  const focused = await locator.evaluate(
    (element) => element.matches(":focus-visible"),
  );
  assert.ok(focused, `${what}: the element holds :focus-visible`);
  const values = await computedStyle(locator, properties);
  await clearInteraction(page);
  return values;
}

/**
 * Exchange `:link` and `:visited` in every live rule of a disposable page's
 * loaded CSSOM, walking grouping and media rules and leaving specificity,
 * declarations, nesting, order and markup untouched. On a page whose links
 * are unvisited, this makes the rules written for visited links apply to the
 * real anchors, so their visited colour is the browser's own computed colour.
 */
export async function swapLinkAndVisited(page: BrowserPage): Promise<void> {
  await page.evaluate(() => {
    const swapped = (text: string): string =>
      text
        .replace(/:visited\b/g, "\u0000visited")
        .replace(/:link\b/g, ":visited")
        .replace(/\u0000visited/g, ":link");
    const walk = (rules: CSSRuleList): void => {
      for (const rule of Array.from(rules)) {
        const style = rule as CSSStyleRule;
        if (typeof style.selectorText === "string" && style.selectorText !== "") {
          style.selectorText = swapped(style.selectorText);
        }
        const grouping = (rule as CSSGroupingRule).cssRules;
        if (grouping !== undefined) walk(grouping);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
  });
}

/**
 * One element's inherited ink and weight as the browser hands them to it: the
 * computed `color` and numeric `font-weight` from its own cascade.
 */
export interface Presentation {
  readonly colour: string;
  readonly weight: string;
}

/** One anchor's presentation at rest and after a swap of the link states. */
export interface LiveLinkStates {
  readonly rest: Presentation;
  readonly visited: Presentation;
}

/** The treatment one control carries: the role its class list names and the cue it shows. */
export interface ActionTreatment {
  /** The action role the element names, such as `action-primary`; "" for none. */
  readonly role: string;
  /** True when the control paints the theme's accent as its own background. */
  readonly filled: boolean;
  /** True when the control draws its own positive solid visible edge. */
  readonly outlined: boolean;
  /** True when the control's word is the theme's accent. */
  readonly accent: boolean;
}

/** One record title beside the control that competes with it, read live. */
export interface PairReading {
  /** The title's own ink and weight at rest. */
  readonly title: Presentation;
  /** The other control's ink and weight at rest. */
  readonly other: Presentation;
  /** True when the title takes the theme's reading ink at title weight. */
  readonly titleReads: boolean;
  /** True when the title and the other control differ in ink or in weight. */
  readonly distinct: boolean;
  /** True when a reader can still tell them apart where an outlined action shares the reading ink. */
  readonly toldApart: boolean;
  /** How the title itself reads as a control: a record name draws none. */
  readonly titleTreatment: ActionTreatment;
  /** How the other control reads as an action. */
  readonly action: ActionTreatment;
}

/** The action roles a control may name in its own class list. */
const ACTION_ROLES = ["action-primary", "action-secondary", "action-danger", "secondary-add"] as const;

/** Read one element's ink and weight as inherited by its computed cascade. */
export async function livePresentation(locator: Locator, what: string): Promise<Presentation> {
  const values = await computedStyle(locator, ["color", "font-weight"]);
  const weight = values["font-weight"] ?? "";
  assert.match(weight, /^\d+$/, `${what}: the browser reports a numeric font-weight, got ${JSON.stringify(weight)}`);
  return { colour: values["color"] ?? "", weight };
}

/** True when a presentation takes the theme's own rest ink at the theme's semibold weight or above. */
export function presentationReadsAsTitle(
  presentation: Presentation,
  tokens: { readonly text: string; readonly semibold: number },
): boolean {
  return sameComputedColor(presentation.colour, tokens.text) && Number(presentation.weight) >= tokens.semibold;
}

/** True when two presentations are told apart by their ink or by their weight. */
export function presentationsDistinct(one: Presentation, other: Presentation): boolean {
  return !sameComputedColor(one.colour, other.colour) || Number(one.weight) !== Number(other.weight);
}

/** Resolve the theme's reading ink and semibold weight in the element's own scope. */
export async function titleTokens(
  page: BrowserPage,
  scope?: Locator,
): Promise<{ readonly text: string; readonly accent: string; readonly semibold: number }> {
  const tokens = await computedTokens(page, ["--text", "--accent"], scope);
  const text = tokens.colors["--text"];
  const accent = tokens.colors["--accent"];
  assert.ok(text !== undefined && accent !== undefined, "the page resolves --text and --accent");
  // The weight token is a bare number, not a length: read it from the token
  // scope's own computed custom property and validate that numeric value.
  const host = scope ?? page.locator("html");
  const raw = await host.evaluate((element) =>
    getComputedStyle(element).getPropertyValue("--weight-semibold").trim(),
  );
  assert.match(
    raw,
    /^\d+(?:\.\d+)?$/,
    `the token scope reports a numeric --weight-semibold, got ${JSON.stringify(raw)}`,
  );
  const semibold = Number(raw);
  assert.ok(Number.isFinite(semibold) && semibold > 0, `--weight-semibold is a positive number, got ${raw}`);
  return { text: text!, accent: accent!, semibold };
}

/** Read how one control reads as an action, independently of its role. */
export async function liveActionTreatment(
  page: BrowserPage,
  locator: Locator,
  what: string,
  scope?: Locator,
): Promise<ActionTreatment> {
  const classes = await locator.evaluate((element) => Array.from(element.classList));
  const role = ACTION_ROLES.find((name) => classes.includes(name)) ?? "";
  const values = await computedStyle(locator, [
    "background-color",
    "border-top-width",
    "border-top-style",
    "border-top-color",
    "color",
  ]);
  const tokens = await computedTokens(page, ["--accent"], scope ?? locator);
  const accent = tokens.colors["--accent"];
  assert.ok(accent !== undefined, `${what}: the accent token resolves in its scope`);
  const borderWidth = computedPixel(values["border-top-width"] ?? "", `${what} border-top-width`);
  return {
    role,
    filled: sameComputedColor(values["background-color"] ?? "", accent!),
    outlined:
      borderWidth > 0 &&
      values["border-top-style"] === "solid" &&
      isPaintedColor(values["border-top-color"] ?? ""),
    accent: sameComputedColor(values["color"] ?? "", accent!),
  };
}

/** True when the control names an action role and shows one of its cues. */
export function recognisableAction(treatment: ActionTreatment): boolean {
  return treatment.role !== "" && (treatment.filled || treatment.outlined || treatment.accent);
}

/**
 * Read one record title beside the control that competes with it at rest:
 * the title's ink and weight, the other control's, whether the title takes the
 * theme's reading ink at title weight, whether they differ in ink or weight,
 * and each one's own action treatment.
 */
export async function observePair(
  page: BrowserPage,
  title: Locator,
  other: Locator,
  what: string,
): Promise<PairReading> {
  await clearInteraction(page);
  const tokens = await titleTokens(page);
  const [titleReading, otherReading] = await Promise.all([
    livePresentation(title, `${what} title`),
    livePresentation(other, `${what} other control`),
  ]);
  const [titleTreatment, action] = await Promise.all([
    liveActionTreatment(page, title, `${what} title`, title),
    liveActionTreatment(page, other, `${what} other control`, other),
  ]);
  const distinct = presentationsDistinct(titleReading, otherReading);
  const titleReads = presentationReadsAsTitle(titleReading, tokens);
  return {
    title: titleReading,
    other: otherReading,
    titleReads,
    distinct,
    toldApart: distinct || (recognisableAction(action) && !recognisableAction(titleTreatment)),
    titleTreatment,
    action,
  };
}

/**
 * Read a link's presentation after a visit on a disposable page whose link and
 * visited rules are exchanged, leaving the caller's page untouched. The title
 * is located afresh in the disposable document by the caller's own finder.
 */
export async function visitedPresentation(
  fixture: BrowserFixture,
  source: PageSource,
  options: PageOptions,
  locate: (page: BrowserPage) => Locator,
  what: string,
): Promise<{ readonly presentation: Presentation; readonly readsAsTitle: boolean }> {
  return await fixture.withPage(source, options, async (page) => {
    await swapLinkAndVisited(page);
    const target = locate(page);
    const presentation = await livePresentation(target, `${what} visited`);
    const tokens = await titleTokens(page);
    return { presentation, readsAsTitle: presentationReadsAsTitle(presentation, tokens) };
  });
}

/** One box's rendered rectangle in viewport coordinates. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** The tolerance, in CSS pixels, that fractional layout rounding may spend. */
export const LAYOUT_EPSILON = 0.5;

/** Read one locator's rendered border box. */
export async function renderedBox(locator: Locator, what: string): Promise<Box> {
  const box = await locator.boundingBox();
  assert.ok(box !== null, `${what}: the element is rendered`);
  return {
    left: box!.x,
    top: box!.y,
    right: box!.x + box!.width,
    bottom: box!.y + box!.height,
    width: box!.width,
    height: box!.height,
  };
}

/**
 * The computed inline-start and inline-end padding accumulated from an element
 * up its actual ancestor chain to the owning container (exclusive).
 */
export async function accumulatedInlineEdges(
  element: Locator,
  container: Locator,
  what: string,
): Promise<{ readonly start: number; readonly end: number }> {
  const edges = await element.evaluate((start, owner) => {
    const padding = (node: Element): { start: number; end: number } => {
      const style = getComputedStyle(node);
      const startSide = style.direction === "rtl" ? "padding-right" : "padding-left";
      const endSide = style.direction === "rtl" ? "padding-left" : "padding-right";
      return {
        start: Number.parseFloat(style.getPropertyValue(startSide)) || 0,
        end: Number.parseFloat(style.getPropertyValue(endSide)) || 0,
      };
    };
    let total = { start: 0, end: 0 };
    for (let node: Element | null = start; node !== null && node !== owner; node = node.parentElement) {
      const own = padding(node);
      total = { start: total.start + own.start, end: total.end + own.end };
    }
    return total;
  }, await container.elementHandle());
  assert.ok(edges !== null, `${what}: the ancestor chain reaches its owning panel`);
  return { start: edges!.start, end: edges!.end };
}

/** One tally list's columns, cells and captions as Chromium laid them out. */
export interface TallyLayout {
  readonly display: string;
  readonly tracks: readonly number[];
  readonly columnGap: number;
  readonly cellDirection: string;
  readonly cellAlign: string;
  readonly cellMinWidth: number;
  readonly captionGap: number;
  readonly captionWrap: string;
  readonly captionBreak: string;
  readonly captionFallback: string;
}

/** Parse Chromium's used grid tracks into pixel widths, failing on a non-pixel token. */
export function usedTracks(value: string, what: string): number[] {
  const parts = value.trim() === "" || value.trim() === "none" ? [] : value.trim().split(/\s+/);
  return parts.map((part) => computedPixel(part, `${what} track`));
}

/** Read one rendered tally list's own columns and its first cell's caption. */
export async function tallyLayout(list: Locator, what: string): Promise<TallyLayout> {
  const values = await list.evaluate((element) => {
    const style = getComputedStyle(element);
    const cells = Array.from(element.children).filter(
      (child) => child.tagName.toLowerCase() === "li",
    );
    const cell = cells[0];
    if (cell === undefined) throw new Error("the tally draws its four cells");
    const cellStyle = getComputedStyle(cell);
    const caption = Array.from(cell.children).find(
      (child) => (child.getAttribute("data-tone") ?? "") !== "",
    );
    if (caption === undefined) throw new Error("the tally cell draws its written caption");
    const captionStyle = getComputedStyle(caption);
    const px = (name: string): number => Number.parseFloat(cellStyle.getPropertyValue(name)) || 0;
    return {
      display: style.display,
      tracks: style.gridTemplateColumns,
      columnGap: Number.parseFloat(style.columnGap) || 0,
      cellDirection: cellStyle.flexDirection,
      cellAlign: cellStyle.alignItems,
      cellMinWidth: px("min-width"),
      captionGap: px("row-gap"),
      captionWrap: captionStyle.textWrap === "" || captionStyle.textWrap === "normal"
        ? captionStyle.whiteSpace
        : captionStyle.textWrap,
      captionBreak: captionStyle.wordBreak,
      captionFallback: captionStyle.overflowWrap,
    };
  });
  return {
    ...values,
    tracks: usedTracks(values.tracks, `${what} grid columns`),
  };
}


// ---------------------------------------------------------------------------
// Chromium stylesheet inspection
// ---------------------------------------------------------------------------

/**
 * One declaration of one style rule, spelled as the author wrote it: the
 * property exactly as named and its whole declared value, not the browser's
 * expanded longhand serialization. `padding:var(--space-2) var(--space-4)`
 * stays one declaration and a repeated property stays two declarations.
 */
export interface InspectedDeclaration {
  readonly property: string;
  readonly value: string;
}

/** One style rule Chromium read from a stylesheet. */
export interface InspectedRule {
  /** The rule's index in source order across the whole inspected sheet. */
  readonly order: number;
  /** The condition text of each grouping rule around it, outermost first. */
  readonly media: readonly string[];
  /** Every selector alternative, split aware of functional pseudo-classes. */
  readonly selectors: readonly string[];
  /** The covered declarations, in source order, duplicate occurrences kept. */
  readonly declarations: readonly InspectedDeclaration[];
}

/** Which properties an inspection keeps on each rule. */
export type DeclarationFilter = (property: string) => boolean;

/** One inspected stylesheet: the rules Chromium read and the CSS it read them from. */
export interface InspectedStylesheet {
  readonly rules: readonly InspectedRule[];
}

/** One declaration of the source audit: its written property and value. */
export interface SourceDeclaration {
  readonly property: string;
  readonly value: string;
}

/** One source rule as written: its selector list and its declarations. */
export interface SourceStylesheetRule {
  readonly selectors: readonly string[];
  readonly declarations: readonly SourceDeclaration[];
}

/** The slash-star sequence that opens a CSS comment. */
const COMMENT_START = "/" + "*";
/** The star-slash sequence that closes a CSS comment. */
const COMMENT_END = "*" + "/";

/**
 * One selector in canonical form. Browser-added combinator whitespace is
 * normalized and a quoted attribute value is unquoted when it needs no quotes,
 * so `.a > b` reads `.a>b` and `.a[href="x"]` reads `.a[href=x]`; every
 * exemption is compared through this one normalization.
 */
export function normalizeSelector(text: string): string {
  return text
    .trim()
    .replace(/\s*([>+~])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/=\s*"([A-Za-z0-9_-]+)"/g, "=$1");
}

/** One media condition in canonical form: no incidental whitespace. */
export function normalizeMedia(text: string): string {
  return text.trim().replace(/\s+/g, "").toLowerCase();
}

/**
 * The alternatives of one selector list: a top-level comma splits them, while
 * a comma inside a functional pseudo-class such as `:is(a,.b)` stays inside
 * its own alternative.
 */
export function selectorAlternatives(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of text) {
    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) {
      parts.push(normalizeSelector(current));
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(normalizeSelector(current));
  return parts.filter((part) => part !== "");
}

/** Remove every CSS comment, respecting quoted strings. */
function stripComments(css: string): string {
  let out = "";
  let index = 0;
  let quote = "";
  while (index < css.length) {
    const char = css[index] ?? "";
    if (quote !== "") {
      out += char;
      if (char === "\\") {
        out += css[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (char === quote) quote = "";
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (css.startsWith(COMMENT_START, index)) {
      const end = css.indexOf(COMMENT_END, index + COMMENT_START.length);
      index = end < 0 ? css.length : end + COMMENT_END.length;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** The index of the brace closing a block opened just before `from`, and whether it closed. */
function blockEnd(css: string, from: number): { readonly at: number; readonly closed: boolean } {
  let depth = 1;
  let quote = "";
  for (let index = from; index < css.length; index += 1) {
    const char = css[index] ?? "";
    if (quote !== "") {
      if (char === "\\") index += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return { at: index, closed: true };
    }
  }
  return { at: css.length, closed: false };
}

/**
 * Split one declaration block on its own top-level semicolons, aware of quoted
 * strings and parentheses, so a `;` or `,` inside a function or string stays
 * inside its declaration.
 */
function splitDeclarations(body: string): string[] {
  const found: string[] = [];
  let current = "";
  let depth = 0;
  let quote = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? "";
    if (quote !== "") {
      current += char;
      if (char === "\\") {
        current += body[index + 1] ?? "";
        index += 1;
      } else if (char === quote) {
        quote = "";
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (char === ";" && depth === 0) {
      found.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  found.push(current);
  return found.map((part) => part.trim()).filter((part) => part !== "");
}

/** The at-rules whose own block holds style rules; every other at-rule is skipped. */
const GROUPING_AT_RULE = /^@(media|supports|layer|container|scope|document|starting-style)\b/i;

/**
 * A source audit of one stylesheet, written beside the CSSOM rules it belongs
 * to. Chromium supplies the rules, their selectors and their enclosing media;
 * the audit keeps only what CSSOM discards: the authored spelling of a value
 * and the count of duplicate occurrences. It matches no selector, resolves no
 * specificity, reads no inheritance and walks no cascade.
 *
 * The rules are returned in the order Chromium reads them: grouping rules are
 * descended into, `@keyframes` and every other non-grouping at-rule skipped.
 * Each rule keeps its whole selector head, so a grouped rule stays one rule.
 */
export function sourceRules(css: string): SourceStylesheetRule[] {
  const text = stripComments(css);
  const rules: SourceStylesheetRule[] = [];
  let index = 0;
  let head = "";
  while (index < text.length) {
    const char = text[index] ?? "";
    if (char === ";") {
      if (head.trim().startsWith("@")) head = "";
      index += 1;
      continue;
    }
    if (char !== "{") {
      head += char;
      index += 1;
      continue;
    }
    const ownHead = head.trim();
    head = "";
    const close = blockEnd(text, index + 1);
    const body = text.slice(index + 1, close.at);
    index = close.closed ? close.at + 1 : text.length;
    if (ownHead.startsWith("@")) {
      if (GROUPING_AT_RULE.test(ownHead)) {
        for (const one of sourceRules(body)) rules.push(one);
      }
      continue;
    }
    const declarations: SourceDeclaration[] = [];
    for (const part of splitDeclarations(body)) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      const property = part.slice(0, colon).trim();
      const value = part.slice(colon + 1).trim();
      if (property === "" || value === "") continue;
      declarations.push({ property, value });
    }
    rules.push({ selectors: selectorAlternatives(ownHead), declarations });
  }
  return rules;
}

/** The prefix of the custom-property markers the inspection copy carries. */
const MARKER_PREFIX = "--dmx-inspect-";

/** One marker of the inspection copy: the rule it sits in and the declaration it stands for. */
interface MarkerRecord {
  readonly rule: number;
  readonly declaration: SourceDeclaration;
}

/** The inspection copy of one stylesheet, and what each marker it carries stands for. */
interface MarkedStylesheet {
  readonly css: string;
  readonly records: ReadonlyMap<string, MarkerRecord>;
  /** The number of declarations the filter covered, so every occurrence can be checked back. */
  readonly covered: number;
  /** Every marker the copy carries, in authored order. */
  readonly markers: readonly string[];
}

/**
 * Rebuild one stylesheet as its inspection copy: each style rule's block keeps
 * only custom-property markers, one for every covered declaration in its
 * authored order, and one plain marker for a rule that covers nothing so the
 * CSSOM walk still sees that rule. Grouping rules are kept with their own
 * condition head, other at-rules skipped, and no selector is rewritten.
 */
function markStylesheet(css: string, filter: DeclarationFilter): MarkedStylesheet {
  const text = stripComments(css);
  const records = new Map<string, MarkerRecord>();
  const markers: string[] = [];
  let covered = 0;
  let rule = 0;
  let markerCount = 0;
  const nextMarker = (): string => {
    const name = `${MARKER_PREFIX}${markerCount}`;
    markerCount += 1;
    markers.push(name);
    return name;
  };
  const rebuild = (from: number, until: number): string => {
    let out = "";
    let cursor = from;
    let head = "";
    while (cursor < until) {
      const char = text[cursor] ?? "";
      if (char === ";") {
        if (head.trim().startsWith("@")) head = "";
        else head += char;
        cursor += 1;
        continue;
      }
      if (char !== "{") {
        head += char;
        cursor += 1;
        continue;
      }
      const ownHead = head.trim();
      head = "";
      const close = blockEnd(text, cursor + 1);
      const body = text.slice(cursor + 1, close.at);
      const after = close.closed ? close.at + 1 : until;
      if (ownHead.startsWith("@")) {
        if (GROUPING_AT_RULE.test(ownHead)) {
          out += `${ownHead}{${rebuild(cursor + 1, close.at)}}`;
        }
        cursor = after;
        continue;
      }
      const ownRule = rule;
      rule += 1;
      const declarations: SourceDeclaration[] = [];
      for (const part of splitDeclarations(body)) {
        const colon = part.indexOf(":");
        if (colon < 0) continue;
        const property = part.slice(0, colon).trim();
        const value = part.slice(colon + 1).trim();
        if (property === "" || value === "") continue;
        declarations.push({ property, value });
      }
      const parts: string[] = [];
      for (const declaration of declarations) {
        if (!filter(declaration.property)) continue;
        const marker = nextMarker();
        records.set(marker, { rule: ownRule, declaration });
        covered += 1;
        parts.push(`${marker}:1`);
      }
      if (parts.length === 0) {
        parts.push(`${nextMarker()}:1`);
      }
      out += `${ownHead}{${parts.join(";")}}`;
      cursor = after;
    }
    return out;
  };
  return { css: rebuild(0, text.length), records, covered, markers };
}

/** One CSSOM style rule as Chromium read it from the inspection copy. */
interface ChromeRule {
  readonly order: number;
  readonly media: readonly string[];
  readonly selectors: readonly string[];
  readonly markers: readonly string[];
}

/**
 * Inspect one stylesheet through Chromium: a detached `CSSStyleSheet` is
 * created in the page and the supplied text loaded into it with `replaceSync`,
 * so the inspection is the browser's own CSSOM read. Source spelling is kept by
 * the marker audit: each covered declaration is replaced by a uniquely numbered
 * custom-property marker in the inspection copy, and the marker's owning rule
 * and selectors are recovered through CSSOM. Every marker must come back, so
 * every occurrence of every covered declaration is accounted for, duplicates
 * included; the rules therefore carry both authored values and authored order.
 *
 * The walk descends into every grouping rule and keeps its condition text, so
 * rules in inactive media branches are inspected as written. This inspects the
 * sheet as a stylesheet — it matches no selector, computes no specificity and
 * resolves no inheritance or cascade.
 */
export async function inspectStylesheet(
  page: BrowserPage,
  css: string,
  filter: DeclarationFilter = () => true,
): Promise<InspectedStylesheet> {
  const marked = markStylesheet(css, filter);
  const found = await page.evaluate((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    const rules: { order: number; media: string[]; selectors: string[]; markers: string[] }[] = [];
    let order = 0;
    const walk = (list: CSSRuleList, media: string[]): void => {
      for (const one of Array.from(list)) {
        const style = (one as CSSStyleRule).style;
        const selectorText = (one as CSSStyleRule).selectorText;
        if (style !== undefined && selectorText !== undefined) {
          const markers: string[] = [];
          for (let index = 0; index < style.length; index += 1) markers.push(style.item(index));
          rules.push({ order, media, selectors: selectorText.split(/\s*,\s*/), markers });
          order += 1;
          continue;
        }
        const children = (one as CSSGroupingRule).cssRules;
        if (children === undefined) continue;
        const condition =
          (one as CSSMediaRule).conditionText ?? (one as CSSMediaRule).media?.mediaText ?? "";
        walk(children, [...media, condition]);
      }
    };
    walk(sheet.cssRules, []);
    return rules;
  }, marked.css);
  const rules: InspectedRule[] = found.map((one) => ({
    order: one.order,
    media: one.media.map(normalizeMedia),
    selectors: selectorAlternatives(one.selectors.join(",")),
    declarations: one.markers
      .map((marker) => marked.records.get(marker))
      .filter((record): record is MarkerRecord => record !== undefined)
      .map((record) => ({ property: record.declaration.property, value: record.declaration.value })),
  }));
  const recovered = rules.reduce((total, one) => total + one.declarations.length, 0);
  assert.equal(recovered, marked.covered, "every covered declaration occurrence is recovered through CSSOM");
  const back = found.flatMap((one) => one.markers);
  assert.deepEqual(back, marked.markers, "every marker written into the inspection copy comes back from CSSOM, in order");
  void css;
  return { rules };
}

/**
 * Inspect the shared stylesheet a live page actually loaded: its own bytes are
 * fetched from the page's origin at the linked content-addressed path, then
 * inspected with the detached copy above, in the page whose browser already
 * resolved the sheet.
 */
export async function inspectLoadedSheet(
  page: BrowserPage,
  filter: DeclarationFilter = () => true,
  expectedPath: string = UI_STYLESHEET_PATH,
): Promise<InspectedStylesheet> {
  const css = await page.evaluate(async (path) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`the stylesheet at ${path} answers ${response.status}`);
    return await response.text();
  }, expectedPath);
  return await inspectStylesheet(page, css, filter);
}
