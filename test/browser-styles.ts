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
export function browserStyles(): BrowserFixture {
  let launching: Promise<Browser> | undefined;
  const browserForFile = (): Promise<Browser> => {
    if (launching === undefined) launching = launchChromium();
    return launching;
  };

  after(async () => {
    if (launching === undefined) return;
    const launched = await launching.then(
      (browser) => browser,
      () => undefined,
    );
    if (launched !== undefined) await launched.close();
  });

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
        const browser = await browserForFile();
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
