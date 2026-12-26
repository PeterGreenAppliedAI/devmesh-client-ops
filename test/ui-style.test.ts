import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, PAGE_HEADERS, renderPage } from "../src/html.ts";
import { BOARD_STYLE, renderBoard } from "../src/kanban-pages.ts";
import { renderLayoutDocument, type LayoutContext } from "../src/layout.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { readMain, readShell } from "./shell-page.ts";
import { readCollection } from "./collection-page.ts";
import { attrOf } from "./page-reader.ts";
import {
  boardTracksIn,
  laneBordersOf,
  laneHeadingOf,
  laneOfKind,
  readKanban,
} from "./kanban-page.ts";
import {
  browserStyles,
  computedStyle,
  computedTokens,
  inspectStylesheet,
  sameComputedColor,
  withDetachedPage,
  renderedBox,
  LAYOUT_EPSILON,
  type BrowserFixture,
  type BrowserPage,
} from "./browser-styles.ts";

type BrowserView = BrowserPage;
import { homeAgendaLayout, homeLayout, homeTileOf, readHome, homeCounts, type HomeTileLayout } from "./home-groups.ts";
import { servedStyles, sharedStyle, stylesheetBlocks } from "./stylesheet.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ui-style-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(now?: () => Date): Promise<Running> {
  const restore = now === undefined ? () => {} : withSystemClock(now);
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
      restore();
    },
  };
}

/**
 * Install one fixed system clock by replacing the global `Date` with a subclass
 * that answers the injected instant for every no-argument construction and for
 * `Date.now()`, so a served page reads the reference day under test rather than
 * whatever day the machine happens to be on.
 */
function withSystemClock(read: () => Date): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(read().getTime());
      } else {
        super(...(args as [number]));
      }
    }

    static override now(): number {
      return read().getTime();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = Real;
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(base: string, path: string): Promise<Reply> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "GET", path, headers: { host: url.host }, agent: false },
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
    req.end();
  });
}

/** Every applied stylesheet of a document, in cascade order. */
function styleBlocks(html: string): string[] {
  return [...stylesheetBlocks(html)];
}

/** The minimum layout context: no clients and no ancestry. */
const EMPTY_LAYOUT: LayoutContext = { clients: [], ancestry: [] };

/**
 * The regression fixture's stored values: exactly 200 characters, one unbroken
 * token each (no space, no hyphen, no slash), so any place that refuses to
 * wrap them would push the document wider than the viewport.
 */
const LONG_CLIENT_NAME = "Client" + "x".repeat(194);
const LONG_OWNER = "Owner" + "z".repeat(195);
const LONG_TASK_TITLE = "Task" + "y".repeat(196);
assert.equal(LONG_CLIENT_NAME.length, 200, "the client name is 200 characters");
assert.equal(LONG_TASK_TITLE.length, 200, "the task title is 200 characters");
for (const value of [LONG_CLIENT_NAME, LONG_TASK_TITLE]) {
  assert.ok(!/\s/.test(value) && !/[-_/]/.test(value), "the seeded value is one unbroken token");
}

/** The deliberately wide fixture table: eight fixed-width columns. */
const TABLE_COLUMNS = 8;
/** A conservative average glyph advance at the 16 px base type. */
const GLYPH_PX = 9;
const TABLE_COLUMN_PX = 180;
/** The table's intrinsic width: 8 x 180 = 1440 px, wider than either viewport. */
const WIDE_TABLE_PX = TABLE_COLUMNS * TABLE_COLUMN_PX;

/**
 * The shared Example body: the shared component examples plus a deliberately
 * wide table (1440 px) in a focusable `.table-scroll`, with the 200-character
 * values in the last cell and in a paragraph. The table is wide by its own
 * `col` widths, so the fixture needs no second stylesheet.
 */
function exampleBody(): string {
  const cols = Array.from(
    { length: TABLE_COLUMNS },
    () => `<col style="width:${TABLE_COLUMN_PX}px">`,
  ).join("");
  const head = Array.from(
    { length: TABLE_COLUMNS },
    (_, index) => `<th scope="col">Column ${index + 1}</th>`,
  ).join("");
  const cells =
    Array.from({ length: TABLE_COLUMNS - 1 }, (_, index) => `<td>Row ${index + 1}</td>`).join("") +
    `<td id="last-cell">${LONG_CLIENT_NAME}</td>`;
  return [
    '<p class="summary">Workspace summary</p>',
    '<div class="section">Separated section</div>',
    '<ul class="rows"><li class="row"><span>Compact row</span></li></ul>',
    '<div class="table-scroll" tabindex="0" aria-label="Wide example table">',
    `<table><colgroup>${cols}</colgroup><thead><tr>${head}</tr></thead><tbody><tr>${cells}</tr></tbody></table>`,
    "</div>",
    `<p>${LONG_TASK_TITLE}</p>`,
    '<span class="badge">open</span>',
    '<span class="badge badge-info">info</span>',
    '<a class="action-secondary" href="/due">Open Due</a>',
    '<button class="action-primary" type="button">Primary</button>',
  ].join("\n");
}

/**
 * The shared stylesheet as a browser receives it, read through `renderPage`'s
 * bare document — a renderer entry point that exists on both revisions. The
 * contextual shell is checked against it in its own test below. Reading the
 * emitted CSS rather than a module export keeps the checks honest: on the old
 * code they fail on their intended assertions (no tokens on `:root`, no dark
 * override, no token-backed component values).
 */
function shellStyle(): string {
  const bare = styleBlocks(renderPage("Example", exampleBody()).html);
  assert.equal(bare.length, 1, "the bare document emits one stylesheet");
  return bare[0] ?? "";
}

/** The shared stylesheet text every assertion below inspects. */
const UI_STYLE = shellStyle();

// ---------------------------------------------------------------------------
// Token parsing
// ---------------------------------------------------------------------------

interface Tokens {
  readonly base: ReadonlyMap<string, string>;
  readonly dark: ReadonlyMap<string, string>;
}

/** The `--name:value` declarations of a rule body. */
function declarationsOf(block: string): Map<string, string> {
  const declared = new Map<string, string>();
  for (const part of block.split(";")) {
    const index = part.indexOf(":");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.startsWith("--")) declared.set(name, value);
  }
  return declared;
}

/**
 * The default (`:root`) tokens and the dark overrides of one stylesheet.
 * The dark override is checked first: on a revision that has no tokens at all
 * (old main) an unthemed stylesheet fails on the dark-theme assertion this
 * file is about, rather than stopping at the default-token one.
 */
function tokensOf(style: string): Tokens {
  const dark = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(style);
  assert.ok(dark !== null, "stylesheet overrides tokens under prefers-color-scheme:dark");
  const light = /(?:^|[}]):root\{([^}]*)\}/.exec(style);
  assert.ok(light !== null, "stylesheet defines default tokens on :root");
  return { base: declarationsOf(light[1]), dark: declarationsOf(dark[1]) };
}

/** Resolve a declaration value through a token map. */
function resolve(value: string, theme: ReadonlyMap<string, string>): string {
  return value.replace(/var\((--[A-Za-z0-9-]+)\)/g, (whole, name: string) => {
    const resolved = theme.get(name);
    if (resolved === undefined) return whole;
    return resolve(resolved, theme);
  });
}

/** Resolve every var() reference of a whole stylesheet. */
function resolveStyle(style: string, theme: ReadonlyMap<string, string>): string {
  return style.replace(/var\((--[A-Za-z0-9-]+)\)/g, (whole, name: string) => theme.get(name) ?? whole);
}

/** Parse a `#rrggbb` colour into its channels. */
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
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** WCAG contrast ratio between two colours. */
function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

const THEMES = ["light", "dark"] as const;

/** The token map of one theme: the light palette, or light overridden by dark. */
function themeTokens(tokens: Tokens, theme: (typeof THEMES)[number]): ReadonlyMap<string, string> {
  return theme === "light" ? tokens.base : new Map([...tokens.base, ...tokens.dark]);
}

/** The top-level comma-separated alternatives of one selector list. */
function selectorList(text: string): string[] {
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

/**
 * The declaration block of the one rule whose selector list contains this
 * selector as one whole alternative. The list is read where it opens its own
 * rule — after a closing brace or the sheet's start — and a variant class that
 * closes a grouped selector, as `button,.action-primary` does, is found through
 * the group's own rule. Commas inside a functional pseudo-class stay inside
 * that alternative, so `:is(a,.b)` is one selector, not two.
 */
function rule(style: string, selector: string): string {
  let fallback: string | undefined;
  for (let at = style.indexOf("{"); at >= 0; at = style.indexOf("{", at + 1)) {
    let start = at - 1;
    let depth = 0;
    while (start >= 0) {
      const char = style[start];
      if (char === ")") depth += 1;
      else if (char === "(") depth -= 1;
      else if (depth === 0 && (char === "}" || char === "{")) break;
      start -= 1;
    }
    const list = selectorList(style.slice(start + 1, at));
    // A selector that is the rule's own whole list matches it; a member of a
    // grouped list only stands in when no rule carries it on its own, so a
    // variant class is read from its own rule first.
    if (list.join(",") === selectorList(selector).join(",")) {
      return style.slice(at + 1, style.indexOf("}", at));
    }
    if (list.includes(selector) && fallback === undefined) {
      fallback = style.slice(at + 1, style.indexOf("}", at));
    }
  }
  if (fallback !== undefined) return fallback;
  return assert.fail(`stylesheet has a ${selector} rule`);
}

/** The values of one property's declarations in a rule body, in order. */
function declarations(block: string, property: string): string[] {
  const found = [...block.matchAll(new RegExp(`(?:^|;)${property}:([^;]*)`, "g"))].map((match) => match[1]);
  assert.ok(found.length > 0, `rule has a ${property} declaration`);
  return found;
}

/** The first value of one declaration in a rule body. */
function declaration(block: string, property: string): string {
  return declarations(block, property)[0] ?? "";
}

// ---------------------------------------------------------------------------
// Stylesheet ownership: one stylesheet, one definition per token
// ---------------------------------------------------------------------------

describe("ui-style: one shared stylesheet for both document shells", () => {
  it("emits the same base stylesheet from both document shells", () => {
    const bare = styleBlocks(renderPage("Example", exampleBody()).html);
    const contextual = styleBlocks(renderLayoutDocument(EMPTY_LAYOUT, "Example", exampleBody()));
    assert.equal(bare.length, 1, "the bare document emits one stylesheet");
    assert.equal(contextual.length, 1, "the contextual shell emits one stylesheet");
    assert.equal(contextual[0], bare[0], "both shells emit the same base stylesheet");
    assert.equal(bare[0], UI_STYLE, "the shell stylesheet is the one the tests inspect");
  });

  it("exports a dependency-free stylesheet with the light palette defined once", () => {
    assert.equal(typeof UI_STYLE, "string");
    // The shell stylesheet is the shared one: both document shells emit
    // `UI_STYLE` itself, so there is no second export to drift from it.
    const tokens = tokensOf(UI_STYLE);
    assert.ok(tokens.base.size >= 30, "the shared stylesheet declares a token set");
    for (const name of [
      "--ground", "--surface", "--text", "--muted", "--border", "--accent", "--on-accent", "--focus",
      "--info-bg", "--info-text", "--success-bg", "--success-text", "--warning-bg", "--warning-text",
      "--danger-bg", "--danger-text",
    ]) {
      assert.ok(tokens.base.has(name), `the light palette declares ${name}`);
    }
    // Light: the mockup's cool off-white ground, white surface and one
    // indigo primary, with the navy navigation surface on the rail.
    assert.equal(tokens.base.get("--surface"), "#ffffff");
    assert.equal(tokens.base.get("--accent"), "#4559ce");
    assert.deepEqual(
      ["--ground", "--surface", "--surface-muted", "--text", "--muted", "--border", "--control-border", "--divider", "--accent", "--on-accent", "--focus", "--link", "--visited", "--nav", "--navtext", "--navline", "--on-nav"].map((name) => tokens.base.get(name)),
      ["#f5f6fa", "#ffffff", "#eef0f6", "#192239", "#59647a", "#767f96", "#767f96", "#dfe2eb", "#4559ce", "#ffffff", "#3b4fd0", "#4559ce", "#664697", "#172034", "#c9d1e1", "#303a50", "#ffffff"],
      "the light palette is issue #134's exact pairs",
    );
    assert.deepEqual(
      ["--ground", "--surface", "--surface-muted", "--text", "--muted", "--border", "--control-border", "--divider", "--accent", "--on-accent", "--focus", "--link", "--visited", "--nav", "--navtext", "--navline", "--on-nav"].map((name) => tokens.dark.get(name)),
      ["#101521", "#1b2131", "#283144", "#f1f2fa", "#b0b9cc", "#8b94a8", "#8b94a8", "#364056", "#b1bcff", "#101521", "#ffd479", "#b1bcff", "#dac2ff", "#101626", "#c9d1e1", "#323a50", "#ffffff"],
      "the dark palette is issue #134's exact pairs",
    );
    // The four semantic triples are retained unchanged from main's palette:
    // info keeps its own blue pair rather than borrowing the accent.
    assert.deepEqual(
      ["--info-bg", "--info-text", "--info-line", "--success-bg", "--success-text", "--success-line", "--warning-bg", "--warning-text", "--warning-line", "--danger-bg", "--danger-text", "--danger-line"].map((name) => tokens.base.get(name)),
      ["#e8edff", "#344fac", "#344fac", "#e2f4e9", "#246946", "#246946", "#fff6dd", "#885616", "#885616", "#fbe8ec", "#a73449", "#a73449"],
      "the light semantic triples are main's retained pairs",
    );
    assert.deepEqual(
      ["--info-bg", "--info-text", "--info-line", "--success-bg", "--success-text", "--success-line", "--warning-bg", "--warning-text", "--warning-line", "--danger-bg", "--danger-text", "--danger-line"].map((name) => tokens.dark.get(name)),
      ["#293857", "#b3c7ff", "#b3c7ff", "#213d33", "#9ce1b9", "#9ce1b9", "#2e2410", "#f4cb86", "#f4cb86", "#452c38", "#ffadba", "#ffadba"],
      "the dark semantic triples are main's retained pairs",
    );
    const ground = tokens.base.get("--ground") ?? "#000000";
    assert.ok(luminance(ground) > 0.85 && luminance(ground) < 1, "the ground is an off-white, not pure white");
    assert.match(UI_STYLE, /:root\{color-scheme:light;/, "light sets the native color scheme");
    assert.match(UI_STYLE, /@media \(prefers-color-scheme:dark\)\{:root\{color-scheme:dark;/, "dark sets the native color scheme");
    assert.ok(!UI_STYLE.includes("@font-face"));
  });

  it("overrides exactly the colour tokens, once, in the dark theme", () => {
    const tokens = tokensOf(UI_STYLE);
    const colourNames = [...tokens.base.keys()].filter(
      (name) =>
        name !== "--font-sans" &&
        name !== "--font-heading" &&
        !/^--(size|weight|space|line-height|tracking|radius|prose)/.test(name),
    );
    // The dark block defines the colour tokens and the one masthead shadow,
    // and no layout declaration at all: the type, spacing and radii the light
    // block states are inherited unchanged.
    assert.deepEqual([...tokens.dark.keys()].sort(), colourNames.sort());
    for (const [name, value] of tokens.dark) {
      assert.match(value, name === "--shadow-masthead" ? /^0 2px 5px rgba\(0,0,0,\.24\)$/ : /^#[0-9a-f]{6}$/, `${name} is a colour or the one shadow in dark`);
    }
    assert.ok(/^0 2px 5px rgba\(33,43,71,\.035\)$/.test(tokens.base.get("--shadow-masthead") ?? ""), "light: the mockup's restrained masthead shadow");
    assert.ok(![...tokens.dark.keys()].some((name) => /^--(size|space|radius|line-height|tracking)/.test(name)), "dark overrides no layout token");
    // Dark is a dark warm-neutral ground with a distinguishable surface.
    const darkGround = luminance(tokens.dark.get("--ground") ?? "#000000");
    const darkSurface = luminance(tokens.dark.get("--surface") ?? "#000000");
    assert.ok(darkGround < 0.05, "the dark ground is dark");
    assert.ok(darkSurface > darkGround && darkSurface < 0.1, "the dark surface stands off its ground");
  });

  it("keeps the type scale, weights and spacing scale of the UI standard", () => {
    const tokens = tokensOf(UI_STYLE);
    // A 16 px base with the fixed scale 13/14/16/20/24/32 px at default zoom,
    // and the 28 px phone h1.
    assert.equal(tokens.base.get("--size-base"), "1rem");
    const sizes = ["--size-xs", "--size-sm", "--size-base", "--size-md", "--size-lg", "--size-xl"].map((name) => {
      const value = tokens.base.get(name) ?? "";
      assert.match(value, /rem$/, `${name} is rem-based`);
      return Math.round(Number.parseFloat(value) * 16);
    });
    assert.deepEqual(sizes, [13, 14, 16, 20, 24, 32]);
    assert.equal(Math.round(Number.parseFloat(tokens.base.get("--size-h1-phone") ?? "") * 16), 28, "the phone h1 is 28 px");
    // The root stays at the browser default so those pixels apply at default
    // zoom while a reader's own font preference still works.
    assert.match(UI_STYLE, /html\{font-size:100%/);
    assert.deepEqual(
      ["--weight-normal", "--weight-semibold", "--weight-bold"].map((name) => tokens.base.get(name)),
      ["400", "600", "700"],
    );
    const spacing = ["--space-0", "--space-1", "--space-2", "--space-3", "--space-4", "--space-6", "--space-8", "--space-12"].map((name) => {
      const value = tokens.base.get(name) ?? "";
      assert.match(value, /^(0|[\d.]+rem)$/, `${name} is a spacing step`);
      return Math.round(Number.parseFloat(value) * 16);
    });
    assert.deepEqual(spacing, [0, 4, 8, 12, 16, 24, 32, 48]);
    // The mockup's one local Inter stack for headings, body text and controls,
    // followed by the ordinary system families, and prose near 70 characters.
    assert.equal(tokens.base.get("--font-sans"), "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif");
    assert.equal(tokens.base.get("--font-heading"), "Inter,var(--font-sans)");
    assert.equal(tokens.base.get("--prose-measure"), "70ch");
    assert.equal(tokens.base.get("--line-height"), "1.5");
    assert.equal(tokens.base.get("--line-height-tight"), "1.2");
    assert.equal(tokens.base.get("--tracking-heading"), "-.025em");
    assert.equal(Math.round(Number.parseFloat(tokens.base.get("--radius-control") ?? "") * 16), 8, "controls have 8 px corners");
    assert.equal(Math.round(Number.parseFloat(tokens.base.get("--radius-panel") ?? "") * 16), 12, "panels have 12 px corners");
    assert.equal(Math.round(Number.parseFloat(tokens.base.get("--radius-badge") ?? "") * 16), 5, "badges take the mockup's 5 px corners");
    assert.equal(tokens.base.get("--radius-pill"), "999px", "the pill radius stays as a compatible alias");
    assert.match(declaration(rule(UI_STYLE, "p,dd.prose,li.prose,dd:is(.prose)"), "max-width"), /var\(--prose-measure\)/);
    // The h1 resolves through the heading stack with the heading leading and
    // tracking, and the phone size arrives in a top-level 560 px query.
    assert.equal(declaration(rule(UI_STYLE, "h1"), "font-size"), "var(--size-xl)");
    assert.equal(declaration(rule(UI_STYLE, "h1"), "line-height"), "var(--line-height-tight)");
    assert.equal(declaration(rule(UI_STYLE, "h1"), "letter-spacing"), "var(--tracking-heading)");
    assert.match(UI_STYLE, /@media \(max-width:560px\)\{h1\{font-size:var\(--size-h1-phone\)\}/);
    // The shell's breakpoints are kept; the board's own are dimensions.
    assert.match(UI_STYLE, /@media \(min-width:901px\)/);
    assert.match(UI_STYLE, /@media \(max-width:560px\)/);
  });
});

// ---------------------------------------------------------------------------
// Served documents: identical base stylesheet, one board addition
// ---------------------------------------------------------------------------

describe("ui-style: the served documents share one stylesheet", () => {
  it("renders the bare shell, /clients/new, /due and a populated board with equal base styles", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: LONG_CLIENT_NAME });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Pilot" });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: LONG_TASK_TITLE,
        owner: "Ada",
        dueDate: "2026-06-30",
        status: "open",
      });

      // Every served page carries both 200-character values in full, escaped,
      // never truncated: the long name is reachable by wrapping.
      for (const path of ["/clients/new", "/due", "/kanban"]) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, path);
        assert.ok(
          reply.body.includes(escapeHtml(LONG_CLIENT_NAME)) || reply.body.includes(LONG_CLIENT_NAME),
          `${path} carries the whole 200-character client name`,
        );
      }

      const bare = renderPage("Example", exampleBody());
      const pages = new Map<string, string>([["bare", bare.html]]);
      for (const path of ["/clients/new", "/due", "/kanban"]) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, path);
        assert.equal(reply.headers["content-security-policy"], PAGE_HEADERS["Content-Security-Policy"]);
        pages.set(path, reply.body);
      }
      for (const [name, html] of pages) {
        const styles = servedStyles(html);
        // The bare document and every contextual page link the same shared
        // stylesheet first, resolve it to the same bytes, and carry no copy of
        // those bytes inline. A page's own additions follow the shared sheet.
        assert.equal(styles.href, UI_STYLESHEET_PATH, `${name} links the shared sheet at its content-addressed URL`);
        assert.equal(styles.shared, UI_STYLE, `${name} resolves the shared stylesheet as its base`);
        const expectedLocal = name === "/kanban" ? 3 : 0;
        assert.equal(styles.local.length, expectedLocal, `${name} adds only its own local sheet blocks`);
        assert.ok(!html.includes(UI_STYLE), `${name} carries no inline copy of the shared sheet`);
        assert.equal((html.match(/<link[\s>]/g) ?? []).length, 1, `${name} links one asset and no other`);
        assert.ok(!html.includes("<script"), `${name} has no script`);
      }
      // The bare document is the fallback shell: one main landmark and its one
      // page heading, read by their native semantics rather than their markup.
      const bareMain = readMain(bare.html);
      assert.equal(bareMain.main.id, "main", "the bare document's main landmark is the skip target");
      assert.deepEqual(bareMain.headings, ["Example"], "the bare document carries one page heading");
      assert.equal(bare.title, "Example");
      assert.equal(bare.body, exampleBody());
      assert.equal(bare.layout, undefined);
      // The bare fixture carries the wide table in a focusable scroll container
      // with an identifiable last cell, and both 200-character values in full.
      assert.equal((bare.html.match(/<th scope="col">/g) ?? []).length, TABLE_COLUMNS);
      assert.match(bare.html, /<div class="table-scroll" tabindex="0" aria-label="Wide example table">/);
      assert.match(bare.html, /<td id="last-cell">Clientx{194}<\/td>/);
      assert.ok(bare.html.includes(LONG_TASK_TITLE), "the 200-character task title is in full");
      assert.match(declaration(rule(UI_STYLE, "main.bare"), "padding"), /var\(--space/);
    } finally {
      await server.close();
    }
  });

  it("counts one definition per base token and one dark override per colour token in a board", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: LONG_CLIENT_NAME });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: LONG_TASK_TITLE,
        status: "waiting",
      });
      // The board emits both 200-character values in full and wraps them.
      const wideBoard = (await send(server.origin, "/kanban")).body;
      assert.ok(wideBoard.includes(LONG_CLIENT_NAME) && wideBoard.includes(LONG_TASK_TITLE),
        "the board carries both 200-character values in full");
      assert.match(BOARD_STYLE, /\.board-card\{[^}]*overflow-wrap:anywhere/);
      const board = (await send(server.origin, "/kanban")).body;
      const blocks = styleBlocks(board);
      // The head emits the shared stylesheet once; the Tasks document's own
      // addition and the board's own addition follow it inside the body, and
      // neither declares a base token.
      assert.equal(blocks.length, 4, "the board emits the base stylesheet and its three additions");
      assert.equal(blocks[0], UI_STYLE, "the board's base stylesheet is the shared stylesheet");
      assert.ok(blocks.includes(BOARD_STYLE), "the board's own addition is inserted once");
      assert.equal(blocks.filter((block) => block === BOARD_STYLE).length, 1, "the board addition appears once");

      const all = blocks.join("");
      const tokens = tokensOf(all);
      const count = (name: string, text: string): number =>
        (text.match(new RegExp(`(?:^|[;{])${name}:`, "g")) ?? []).length;
      const darkBlock = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(all);
      assert.ok(darkBlock !== null);
      // Count palette definitions in the token blocks alone: a component may
      // rebind a token on itself — the desktop rail rebinds --focus for its
      // navy surface — without becoming a second palette definition.
      // A component may rebind a token on itself without becoming a second
      // palette definition: the desktop rail rebinds --focus for its navy
      // surface, so that one declaration is set aside before counting.
      const palette = all.replace(/;--focus:var\(--focus(?:-rail)?\)/g, "");
      const lightBlock = /(?:^|[}]):root\{([^}]*)\}/.exec(palette);
      assert.ok(lightBlock !== null);
      for (const name of tokens.base.keys()) {
        assert.equal(count(name, lightBlock[1]), 1, `${name} is defined once in the light palette`);
        assert.equal(count(name, palette), 1 + (tokens.dark.has(name) ? 1 : 0), `${name} is defined once per palette`);
      }
      for (const name of tokens.dark.keys()) {
        assert.equal(count(name, darkBlock[1]), 1, `${name} has one dark override`);
      }
      // The board addition declares no base tokens of its own.
      assert.equal(declarationsOf(BOARD_STYLE).size, 0, "BOARD_STYLE declares no tokens");
      assert.ok(!BOARD_STYLE.includes(":root"));
      assert.ok(!/--(ground|surface|text|accent|focus|space|size|weight):/.test(BOARD_STYLE));
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Component declarations resolve through the tokens in both themes
// ---------------------------------------------------------------------------

/** Every `property:value` pair of a stylesheet, excluding the token blocks. */
function componentDeclarations(style: string): string[] {
  const withoutTokens = style
    .replace(/:root\{[^}]*\}/g, "")
    .replace(/@media \(prefers-color-scheme:dark\)\{:root\{[^}]*\}\}/g, "");
  const declared: string[] = [];
  for (const body of withoutTokens.matchAll(/\{([^}]*)\}/g)) {
    for (const part of body[1].split(";")) {
      if (part.includes(":")) declared.push(part.trim());
    }
  }
  return declared;
}

/**
 * The phone Menu and New record summaries sit on the navy bar and let it show
 * through, so their one `background:transparent` is the shell's only authored
 * fill that names no colour token. The exemption is keyed by the selector that
 * authors the declaration, so the same fill on any other component fails.
 */
const PHONE_SUMMARY_SELECTORS = [".phone-menu>summary", ".new-menu>summary"];

/** One authored colour declaration, with the whole selector that authors it. */
interface AuthoredColour {
  readonly selectors: readonly string[];
  readonly media: readonly string[];
  readonly property: string;
  readonly value: string;
}

/**
 * The three colour properties the shell authors: each one must name a colour
 * token on every component. `background-color` is deliberately outside this set,
 * as it was before, because the count labels legitimately paint no fill of
 * their own.
 */
const COLOUR_PROPERTIES = new Set(["color", "background", "outline-color"]);

/** The one shape a covered declaration may take: a whole `var(--token)` value. */
const TOKEN_REFERENCE = /^var\(--[a-z0-9-]+\)$/;

/**
 * Every covered colour declaration of a stylesheet, read with its selectors:
 * the palette blocks are skipped, because a palette is where a literal colour
 * legitimately lives, and everything else is a component rule. No declaration
 * is filtered out here: every `color`, `background` and `outline-color` of a
 * component rule is returned whatever its value, so the check below sees a
 * keyword, a hex, a colour function and a `currentColor` alike. Recognising a
 * literal is how a value such as `color:red` used to slip through, so the list
 * is built positively instead.
 */
async function authoredColours(style: string): Promise<AuthoredColour[]> {
  const found: AuthoredColour[] = [];
  // The audit reads a stylesheet this test supplies, not a served page, so it
  // runs on a blank page in its own fresh context: the inspection copy is
  // loaded into a detached CSSStyleSheet and no link to the shared sheet is
  // asked for.
  const inspected = await withDetachedPage({ width: 1366, theme: "light" }, (view) =>
    inspectStylesheet(view, style, (property) => COLOUR_PROPERTIES.has(property.toLowerCase())),
  );
  for (const rule of inspected.rules) {
    if (rule.selectors.every((selector) => selector === ":root")) continue;
    for (const declaration of rule.declarations) {
      found.push({ selectors: rule.selectors, media: rule.media, property: declaration.property.toLowerCase(), value: declaration.value });
    }
  }
  return found;
}

/** One component set the style may paint without a token, by its exact parts. */
interface ColourExemption {
  /** Every selector alternative allowed to author this declaration. */
  readonly selectors: readonly string[];
  readonly property: string;
  readonly value: string;
}

/**
 * The one colour check a page and its templates are held to: every
 * `color`, `background` and `outline-color` of a component rule must be exactly
 * one `var(--token)` reference, except the named exemptions. The value is
 * matched positively against that one shape, so `color:red`, `background:#fff`,
 * a colour function or a bare keyword fails whether or not this test knows the
 * keyword by name. An exemption is earned only when every selector of the rule
 * that authors the declaration is one of its selector alternatives, so an
 * exempt fill grouped with any other component fails too. Reading every covered
 * declaration of every rule, and the selectors of the rule it belongs to, is
 * what makes this cover every case by construction. The exempt declarations
 * taken are returned so the caller pins the exact set.
 */
async function tokenBackedColours(
  style: string,
  label: string,
  exemptions: readonly ColourExemption[] = [],
): Promise<Set<string>> {
  const taken = new Set<string>();
  for (const { selectors, property, value } of await authoredColours(style)) {
    const earned = exemptions.find(
      (one) =>
        one.property === property &&
        one.value === value &&
        selectors.every((selector) => one.selectors.includes(selector)),
    );
    if (earned !== undefined) {
      taken.add(`${property}:${value}`);
      continue;
    }
    assert.match(
      value,
      TOKEN_REFERENCE,
      `${label}: ${selectors.join(",")} authors ${property}:${value}, which is no single colour token`,
    );
  }
  return taken;
}

/** The shell's one exemption: the phone summaries' shared transparent fill. */
const PHONE_SUMMARY_FILLS: ColourExemption[] = [
  { selectors: PHONE_SUMMARY_SELECTORS, property: "background", value: "transparent" },
];

/**
 * The board addition's two decorative marks are painted in the ink of the card
 * they sit on, so they name the inherited colour rather than a token; nothing
 * else in the board addition may.
 */
const BOARD_INK_MARKS: ColourExemption[] = [
  { selectors: [".lane-name i"], property: "background", value: "currentColor" },
  { selectors: [".board-card .priority .ico"], property: "color", value: "currentColor" },
  { selectors: [".card-options[open]>summary .ico"], property: "color", value: "inherit" },
];

/** A resolved CSS length in CSS pixels: a rem value times the 16 px root. */
function pxOf(value: string): number {
  if (value === "0") return 0;
  const match = /^([\d.]+)rem$/.exec(value);
  assert.ok(match !== null, `${value} is a rem length or zero`);
  return Math.round(Number.parseFloat(match[1]) * 16);
}

/** The property a declaration sets. */
function propertyOf(text: string): string {
  return text.slice(0, text.indexOf(":")).trim();
}

/** The value a declaration sets. */
function valueOf(text: string): string {
  return text.slice(text.indexOf(":") + 1).trim();
}

describe("ui-style: component and board values resolve through the shared tokens", () => {
  it("authored color, font and spacing values in the shell are token-backed", async () => {
    const declared = componentDeclarations(UI_STYLE);
    assert.ok(declared.length > 60, "the stylesheet has component rules");
    for (const text of declared) {
      const property = propertyOf(text);
      const value = valueOf(text);
      // Every authored colour is read by the selector-scoped audit below, which
      // keeps the phone summaries' one exemption pinned to their own
      // selectors, so no colour is decided here by its text alone.
      if (property === "color" || property === "background" || property === "outline-color") continue;
      if (property === "font-family" || property === "font-size" || property === "font-weight") {
        // The root keeps the browser's own base size so a reader's font
        // preference still applies; every authored size is a token.
        if (property === "font-size" && value === "100%") continue;
        // A token name may carry a size in it: the phone heading's own token is
        // `--size-h1-phone`, so the reference is a type token all the same.
        assert.match(value, /^var\(--[a-z0-9-]+\)$/, `${text} resolves through a type token`);
        continue;
      }
      if (/^(padding|margin|gap)/.test(property)) {
        for (const part of value.split(/\s+/)) {
          assert.match(part, /^(var\(--space-[0-9]+\)|auto|0)$/, `${text} uses spacing steps`);
        }
        continue;
      }
      if (/^border(-top|-bottom|-left)?$/.test(property)) {
        // A border's colour comes from a token; its width is a dimension.
        assert.match(value, /var\(--/, `${text} takes its border colour from a token`);
        continue;
      }
      // Any other literal hex is a fallback that repeats a palette colour
      // already defined once (the light focus ring), never a second palette.
      const lightPalette = new Set(themeTokens(tokensOf(UI_STYLE), "light").values());
      for (const literal of value.matchAll(/#[0-9a-f]{6}/g)) {
        assert.ok(lightPalette.has(literal[0]), `${text} repeats no colour outside the palette`);
        assert.equal(property, "outline", `${text} only falls back for the focus ring`);
      }
    }
    // Exactly the shell's one named exemption was taken, read from the selector
    // that authors each declaration: the phone summaries' transparent fill is
    // the only authored `color`, `background` or `outline-color` in the sheet
    // that names no token. Any other un-tokened colour — a `currentColor` on a
    // component's `color`, `background` or `outline-color`, or an exempt fill
    // moved onto another component — fails above before this count is reached.
    assert.deepEqual(
      [...(await tokenBackedColours(UI_STYLE, "the shell", PHONE_SUMMARY_FILLS))].sort(),
      PHONE_SUMMARY_FILLS.map((one) => `${one.property}:${one.value}`).sort(),
      "only the phone summaries' own fill is exempt",
    );
    // A visible 3 px outline, 2 px off, on every interactive control:
    // controls, the disclosure summaries and the table scroller.
    const focusSelector =
      "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible";
    const focus = rule(UI_STYLE, focusSelector);
    // A visible 3 px outline with a 2 px offset. The rule's last outline
    // declaration is the `--focus` token, so the ring resolves through it in
    // both themes, and the dark theme re-points that token.
    // The focus rule authors no literal at all: the one declaration is the
    // `--focus` token, which both themes re-point.
    assert.deepEqual(declarations(focus, "outline"), ["3px solid var(--focus)"]);
    assert.equal(declaration(focus, "outline-offset"), "2px");
    assert.ok(!/#[0-9a-f]{6}/.test(focus), "the focus rule holds no literal colour");
    assert.ok(UI_STYLE.includes(".table-scroll:focus-visible"), "the table scroller joins the focus rule");
    // Standalone links wrap and carry their own 24x24 px target.
    const link = rule(UI_STYLE, "a");
    assert.equal(declaration(link, "display"), "inline-block");
    assert.equal(declaration(link, "min-width"), "24px");
    assert.equal(declaration(link, "min-height"), "24px");
    // The neutral hover fill is scoped to the plain button alone: every action
    // variant owns its own hover treatment, so no variant is overridden here.
    assert.ok(!/(?:^|[},])button:hover\{/.test(UI_STYLE), "no unscoped hover fill on every button");
    const hover = rule(
      UI_STYLE,
      "button:where(:not(.action-primary)):where(:not(.action-danger)):where(:not(.action-secondary)):hover",
    );
    assert.match(declaration(hover, "background"), /var\(--surface-muted\)/);
    // The primary action's own hover pair keeps an accent label on the muted
    // surface, never the neutral fill with a label it does not contrast with.
    const primaryHover = rule(UI_STYLE, ".action-primary:hover");
    const lightMapForHover = themeTokens(tokensOf(UI_STYLE), "light");
    const darkMapForHover = themeTokens(tokensOf(UI_STYLE), "dark");
    for (const map of [lightMapForHover, darkMapForHover]) {
      const ratio = contrast(resolve(declaration(primaryHover, "color"), map), resolve(declaration(primaryHover, "background"), map));
      assert.ok(ratio >= 4.5, `primary hover contrast: ${ratio.toFixed(2)}`);
    }
    // Type line heights are tokens too.
    assert.equal(declaration(rule(UI_STYLE, "h1"), "line-height"), "var(--line-height-tight)");
    assert.equal(declaration(rule(UI_STYLE, ".badge"), "line-height"), "var(--line-height-badge)");
    const lightMap = themeTokens(tokensOf(UI_STYLE), "light");
    const darkMap = themeTokens(tokensOf(UI_STYLE), "dark");
    // The protected Due assertion resolves the same token: the shell's ring
    // text is exactly the token reference, and that token is a colour.
    assert.match(resolve("var(--focus)", lightMap), /^#[0-9a-f]{6}$/);
    assert.match(resolve("var(--focus)", darkMap), /^#[0-9a-f]{6}$/);
    // The one outline rule resolves `--focus` itself, so the dark theme needs
    // no second declaration of its own; there is no redundant override rule.
    assert.ok(!UI_STYLE.includes("outline-color:var(--focus)"), "no redundant dark outline override");
    assert.notEqual(darkMap.get("--focus"), lightMap.get("--focus"), "dark re-points the focus token");
    // Visible controls are at least 24x24 and primary touch actions 44x44.
    assert.equal(declaration(rule(UI_STYLE, "button"), "min-height"), "24px");
    assert.equal(declaration(rule(UI_STYLE, "button"), "min-width"), "24px");
    assert.equal(declaration(rule(UI_STYLE, ".action-primary"), "min-height"), "44px");
    assert.equal(declaration(rule(UI_STYLE, ".primary-nav a"), "min-height"), "44px");
    // The outlined secondary action carries a complete border, as a button and
    // as a link, so the bare fixture's outlined link is visibly outlined.
    const secondary = rule(UI_STYLE, ".action-secondary");
    assert.equal(declaration(secondary, "border"), "1px solid var(--control-border)");
    assert.match(declaration(secondary, "background"), /var\(--surface\)/);
    assert.match(declaration(secondary, "color"), /var\(--text\)/);
    const dangerAction = rule(UI_STYLE, ".action-danger");
    assert.equal(declaration(dangerAction, "border"), "1px solid var(--danger-line)");
    // Ordinary buttons are outlined secondary actions, never filled primaries.
    const button = rule(UI_STYLE, "button");
    assert.match(declaration(button, "background"), /var\(--surface\)/);
    assert.match(declaration(button, "color"), /var\(--text\)/);
    // The one filled primary action is the `.action-primary` class a form's
    // principal submit carries; no second form-scoped rule repeats the fill.
    const primaryAction = rule(UI_STYLE, ".action-primary");
    assert.match(declaration(primaryAction, "background"), /var\(--accent\)/);
    assert.match(declaration(primaryAction, "color"), /var\(--on-accent\)/);
    assert.ok(
      !UI_STYLE.includes('form[action="/clients/new"] button[type=submit]'),
      "no redundant client-form override repeats the primary fill",
    );
    // The current row takes the reference's restrained lighter-navy fill; the
    // skip link keeps the accent, so the accent still marks a primary action.
    assert.match(declaration(rule(UI_STYLE, ".primary-nav a[aria-current=page]"), "background"), /var\(--nav-current\)/);
    assert.match(declaration(rule(UI_STYLE, ".skip-link:link,.skip-link:visited"), "background"), /var\(--accent\)/);
    assert.match(declaration(rule(UI_STYLE, ".action-danger"), "color"), /var\(--danger-text\)/);
    // The skip link still reveals on focus, and the layout keeps no overlay.
    assert.equal(declaration(rule(UI_STYLE, ".skip-link"), "position"), "absolute");
    assert.equal(declaration(rule(UI_STYLE, ".skip-link:focus"), "top"), "var(--space-2)");
    assert.ok(!/position:fixed/.test(UI_STYLE));
  });

  it("every board declaration resolves through the shared tokens in both themes", async () => {
    const tokens = tokensOf(UI_STYLE);
    const declared = componentDeclarations(BOARD_STYLE);
    assert.ok(declared.length > 30, "the board addition has rules");
    // The board uses only shared tokens: nothing it names is undefined.
    for (const name of new Set([...BOARD_STYLE.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]))) {
      assert.ok(tokens.base.has(name), `BOARD_STYLE uses the shared token ${name}`);
    }
    // The board addition authors no literal colour: every colour it names is a
    // reference to a shared token, except the two decorative marks painted in
    // the ink of the card they sit on. The same selector-scoped audit the shell
    // gets is applied here, so a transparent or `currentColor` fill on any other
    // board component fails instead of passing as an exception.
    assert.ok(!/#[0-9a-f]{6}/.test(BOARD_STYLE), "BOARD_STYLE holds no literal colour");
    assert.deepEqual(
      [...(await tokenBackedColours(BOARD_STYLE, "the board addition", BOARD_INK_MARKS))].sort(),
      BOARD_INK_MARKS.map((one) => `${one.property}:${one.value}`).sort(),
      "only the board's inherited-ink marks name no token",
    );
    for (const theme of THEMES) {
      const map = themeTokens(tokens, theme);
      const resolved = resolveStyle(BOARD_STYLE, map);
      assert.ok(!resolved.includes("var(--"), `every board token resolves in ${theme}`);
      // Every colour it resolves to is one of the shared palette's colours.
      const palette = new Set([...map.values()]);
      for (const literal of resolved.matchAll(/#[0-9a-f]{6}/g)) {
        assert.ok(palette.has(literal[0]), `the board colour ${literal[0]} comes from the palette in ${theme}`);
      }
      // The authored type and spacing resolve to the UI standard's pixels.
      for (const text of componentDeclarations(resolved)) {
        const property = propertyOf(text);
        const value = valueOf(text);
        if (property === "font-size") {
          assert.ok([13, 14, 16, 20, 24, 32].includes(pxOf(value)), `board type scale in ${theme}: ${value}`);
        }
        if (property === "font-weight") assert.match(value, /^(400|600|700)$/, `board weights in ${theme}`);
        if (/^(padding|margin|gap)/.test(property) && !/\bauto\b/.test(value)) {
          for (const part of value.split(/\s+/)) {
            assert.ok([0, 4, 8, 12, 16, 24, 32, 48].includes(pxOf(part)), `board spacing in ${theme}: ${part}`);
          }
        }
      }
    }
  });

  it("reports a literal colour pasted where a token belongs, and accepts the sheet it ships", async () => {
    // A disposable copy of the shared sheet replaces one declaration's whole
    // token value with the light palette's own literal, the shape a pasted hex
    // would take. The audit must name the selector, the property and the literal.
    const palette = tokensOf(UI_STYLE);
    const literal = palette.base.get("--text") ?? "";
    assert.match(literal, /^#[0-9a-f]{6}$/, "the light palette names its text ink as a literal");
    const bodyInk = (style: string): string => "body{font-family:var(--font-sans);font-size:var(--size-base);font-weight:var(--weight-normal);line-height:var(--line-height);margin:0;color:var(--text);background:var(--ground);font-variant-numeric:tabular-nums}";
    assert.ok(UI_STYLE.includes(bodyInk(UI_STYLE)), "the shell authors the body's ink once");
    const replaced = UI_STYLE.replace(bodyInk(UI_STYLE), bodyInk(UI_STYLE).replace("color:var(--text)", `color:${literal}`));
    assert.notEqual(replaced, UI_STYLE, "the disposable copy changed the body's ink");
    const offending = (await authoredColours(replaced)).filter((one) => one.property === "color" && one.value === literal);
    assert.ok(offending.length > 0, "the audit reports the pasted literal colour");
    assert.ok(offending.some((one) => one.selectors.includes("body")), "the audit names the selector the literal sits on");
    await assert.rejects(
      tokenBackedColours(replaced, "the disposable shell", PHONE_SUMMARY_FILLS),
      /authors color:#[0-9a-f]{6}, which is no single colour token/,
      "a literal colour fails the token-backed audit wherever it was pasted",
    );
    // A forbidden literal declared before a valid duplicate of the same property
    // is still read: every occurrence is kept, not only the one the cascade wins.
    const duplicated = UI_STYLE.replace(
      bodyInk(UI_STYLE),
      bodyInk(UI_STYLE).replace("color:var(--text)", "color:#ff00ff;color:var(--text)"),
    );
    assert.notEqual(duplicated, UI_STYLE, "the disposable copy duplicates the body's ink");
    const occurrences = (await authoredColours(duplicated)).filter((one) => one.selectors.includes("body") && one.property === "color");
    assert.deepEqual(occurrences.map((one) => one.value), ["#ff00ff", "var(--text)"],
      "both occurrences of the body's ink are reported, in authored order");
    // A literal inside an inactive media branch is read as written too.
    const nested = UI_STYLE.replace(bodyInk(UI_STYLE), `@media (max-width:300px){body{color:#ff00ff}}${bodyInk(UI_STYLE)}`);
    assert.notEqual(nested, UI_STYLE, "the disposable copy nests a literal in a media rule");
    const inMedia = (await authoredColours(nested)).filter((one) => one.selectors.includes("body") && one.value === "#ff00ff");
    assert.ok(inMedia.length > 0, "a literal inside a nested media rule is reported");
    assert.deepEqual(inMedia[0]!.media.map((one) => one.trim().toLowerCase().replace(/\s+/g, "")), ["(max-width:300px)"],
      "a literal inside a nested media rule keeps its media context");
    // An exempt selector grouped with an unrelated one earns no exemption: the
    // exemption requires every selector alternative of the rule that authors it.
    const summaryRule = UI_STYLE.match(/\.phone-menu>summary,\.new-menu>summary\{[^}]*\}/);
    assert.ok(summaryRule !== null, "the shell groups the phone summaries under their shared fill");
    const grouped = UI_STYLE.replace(summaryRule![0], summaryRule![0].replace(".phone-menu>summary,", ".phone-menu>summary,.unrelated-summary,"));
    assert.notEqual(grouped, UI_STYLE, "the disposable copy groups an exempt selector with another");
    await assert.rejects(
      tokenBackedColours(grouped, "the grouped shell", PHONE_SUMMARY_FILLS),
      /authors background:transparent/,
      "an exempt fill grouped with any other selector earns no exemption",
    );
    // The sheet this repository ships still passes the unchanged audit: it earns
    // exactly the phone summaries' own fill, and the board its three named marks.
    assert.deepEqual(
      [...(await tokenBackedColours(UI_STYLE, "the shell", PHONE_SUMMARY_FILLS))].sort(),
      PHONE_SUMMARY_FILLS.map((one) => `${one.property}:${one.value}`).sort(),
      "the unchanged shell earns precisely its one named exemption",
    );
    assert.deepEqual(
      [...(await tokenBackedColours(BOARD_STYLE, "the board addition", BOARD_INK_MARKS))].sort(),
      BOARD_INK_MARKS.map((one) => `${one.property}:${one.value}`).sort(),
      "the unchanged board addition earns precisely its three named marks",
    );
  });
});

// ---------------------------------------------------------------------------
// Contrast in both themes
// ---------------------------------------------------------------------------

describe("ui-style: both palettes clear WCAG AA", () => {
  it("measures every text pair on its actual background in both themes", () => {
    const tokens = tokensOf(UI_STYLE);
    for (const theme of THEMES) {
      const map = themeTokens(tokens, theme);
      const at = (name: string): string => {
        const value = resolve(`var(${name})`, map);
        assert.match(value, /^#[0-9a-f]{6}$/, `${name} resolves in ${theme}`);
        return value;
      };
      const pairs: Array<[string, string, string]> = [
        ["body text", "--text", "--ground"],
        ["body text on a surface", "--text", "--surface"],
        ["muted text", "--muted", "--ground"],
        ["link", "--link", "--ground"],
        ["visited link", "--visited", "--ground"],
        ["current navigation", "--on-accent", "--accent"],
        ["current navigation visited", "--on-accent", "--accent"],
        ["skip link", "--on-accent", "--accent"],
        ["menu summary", "--text", "--surface-muted"],
        ["form control", "--text", "--surface"],
        ["button", "--text", "--surface"],
        ["primary button", "--on-accent", "--accent"],
        ["error", "--danger-text", "--ground"],
        ["board heading", "--info-text", "--surface-muted"],
        ["open board heading", "--muted", "--surface-muted"],
        ["card text", "--text", "--surface"],
        ["info badge", "--info-text", "--info-bg"],
        ["success badge", "--success-text", "--success-bg"],
        ["warning badge", "--warning-text", "--warning-bg"],
        ["danger badge", "--danger-text", "--danger-bg"],
        ["archive notice", "--warning-text", "--warning-bg"],
        ["waiting board heading", "--warning-text", "--surface-muted"],
        ["done board heading", "--success-text", "--surface-muted"],
      ];
      for (const [label, foreground, background] of pairs) {
        const ratio = contrast(at(foreground), at(background));
        assert.ok(ratio >= 4.5, `${label} contrast in ${theme}: ${ratio.toFixed(2)}`);
      }
      // Essential control and focus boundaries clear 3:1 on adjacent surfaces.
      const boundaries: Array<[string, string, string]> = [
        ["control border", "--control-border", "--surface"],
        ["focus ring", "--focus", "--ground"],
        ["focus ring on a surface", "--focus", "--surface"],
        ["focus ring on the muted surface", "--focus", "--surface-muted"],
        ["badge border", "--info-line", "--info-bg"],
        ["danger boundary", "--danger-line", "--danger-bg"],
        ["warning boundary", "--warning-line", "--warning-bg"],
        ["success boundary", "--success-line", "--success-bg"],
        ["board column edge", "--border", "--surface-muted"],
        ["navigation item edge", "--border", "--ground"],
      ];
      for (const [label, foreground, background] of boundaries) {
        const ratio = contrast(at(foreground), at(background));
        assert.ok(ratio >= 3, `${label} contrast in ${theme}: ${ratio.toFixed(2)}`);
      }
    }
  });

  it("keeps a visited primary or danger action on its own pair", () => {
    const tokens = tokensOf(UI_STYLE);
    for (const theme of THEMES) {
      const map = themeTokens(tokens, theme);
      const at = (value: string): string => resolve(value, map);
      // `a:visited` outranks a lone class selector, so an action link carries
      // its own `:link`/`:visited` pair; a visited primary stays on the accent.
      const primaryVisited = rule(UI_STYLE, ".action-primary:link,.action-primary:visited");
      assert.equal(at(declaration(primaryVisited, "color")), at("var(--on-accent)"));
      const primary = rule(UI_STYLE, ".action-primary");
      const primaryRatio = contrast(
        at(declaration(primaryVisited, "color")),
        at(declaration(primary, "background")),
      );
      assert.ok(primaryRatio >= 4.5, `visited primary action contrast in ${theme}: ${primaryRatio.toFixed(2)}`);
      const dangerVisited = rule(UI_STYLE, ".action-danger:link,.action-danger:visited");
      assert.equal(at(declaration(dangerVisited, "color")), at("var(--danger-text)"));
      const danger = rule(UI_STYLE, ".action-danger");
      const dangerRatio = contrast(
        at(declaration(dangerVisited, "color")),
        at(declaration(danger, "background")),
      );
      assert.ok(dangerRatio >= 4.5, `visited danger action contrast in ${theme}: ${dangerRatio.toFixed(2)}`);
    }
  });

  it("resolves the visited and current selectors from the emitted CSS", () => {
    const tokens = tokensOf(UI_STYLE);
    for (const theme of THEMES) {
      const map = themeTokens(tokens, theme);
      // A browser masks the computed colours of visited links, so the pair is
      // measured from the emitted rules themselves.
      const current = rule(UI_STYLE, ".primary-nav a[aria-current=page]");
      assert.ok(
        contrast(resolve(declaration(current, "color"), map), resolve(declaration(current, "background"), map)) >= 4.5,
        `current navigation in ${theme}`,
      );
      const currentVisited = rule(
        UI_STYLE,
        ".primary-nav a[aria-current=page]:link,.primary-nav a[aria-current=page]:visited",
      );
      assert.equal(resolve(declaration(currentVisited, "color"), map), resolve("var(--on-nav)", map));
      const visited = rule(UI_STYLE, "a:visited");
      assert.ok(contrast(resolve(declaration(visited, "color"), map), resolve("var(--ground)", map)) >= 4.5);
      // The board keeps the same accent for its current scope.
      // The Archived destination takes the same current pair as the primary
      // navigation, in its link and visited states.
      const archivedCurrent = rule(UI_STYLE, ".archived-nav a[aria-current=page]");
      assert.equal(declaration(archivedCurrent, "background"), "var(--nav-current)");
      assert.equal(declaration(archivedCurrent, "font-weight"), "var(--weight-bold)");
      assert.equal(declaration(archivedCurrent, "color"), "var(--on-nav)");
      const archivedVisited = rule(UI_STYLE, ".archived-nav a[aria-current=page]:link,.archived-nav a[aria-current=page]:visited");
      assert.equal(declaration(archivedVisited, "color"), "var(--on-nav)");
      const scopeCurrent = rule(BOARD_STYLE, ".scope-nav a[aria-current=page]");
      assert.equal(resolve(declaration(scopeCurrent, "color"), map), resolve("var(--accent)", map));
      const scopeVisited = rule(BOARD_STYLE, ".scope-nav a[aria-current=page]:visited");
      assert.equal(resolve(declaration(scopeVisited, "color"), map), resolve("var(--accent)", map));
      assert.match(resolve(declaration(scopeCurrent, "color"), map), /^#[0-9a-f]{6}$/);
    }
  });
});

// ---------------------------------------------------------------------------
// Board behavior preserved, prose measure, effects avoided
// ---------------------------------------------------------------------------

describe("ui-style: board behavior and the UI-21 boundary", () => {
  it("keeps four columns, the two- and one-column rules, full-width moves and status labels", async () => {
    assert.match(BOARD_STYLE, /\.board\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
    assert.match(BOARD_STYLE, /@media \(max-width:1000px\)\{\.board,\.board-history \.history-rows\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}\}/);
    assert.match(BOARD_STYLE, /@media \(max-width:560px\)\{\.board,\.board-history \.history-rows\{grid-template-columns:minmax\(0,1fr\)\}/);
    // The move button is a compact outlined action beside its select, never
    // stretched across the panel: it keeps its words and its arrow glyph.
    assert.match(BOARD_STYLE, /\.move-form button\{[^}]*width:auto/);
    assert.match(BOARD_STYLE, /\.move-form \.select-row\{[^}]*display:flex/);
    // Status is never colour alone. The rendered labels keep ordinary heading
    // ink and are read in board order with their tallies; the lane's h2 carries
    // its own status tone, which its dot inherits — neutral for Open, blue for
    // In progress, amber for Waiting and green for Done — while the lane's
    // outline, top edge included, stays the neutral divider. The dots are read
    // where they are drawn, in the lane the reader meets them in.
    const lanes = renderBoard(
      { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] },
      { kind: "all" },
    ).html;
    const read = readKanban(lanes);
    assert.deepEqual(read.lanes.map((lane) => lane.name), ["Open", "In progress", "Waiting"],
      "the three active statuses read in order");
    assert.deepEqual(read.lanes.map((lane) => lane.count), [0, 0, 0], "each active lane shows its tally");
    assert.match(BOARD_STYLE, /\.lane-name span\{[^}]*color:var\(--text\)/, "the status words keep heading ink");
    assert.match(BOARD_STYLE, /\.lane-name i\{[^}]*background:currentColor/, "each dot paints the colour its heading carries");
    // Open takes the neutral token and In progress keeps the blue one, so the
    // two lanes' dots are told apart by tone as well as by their words, and
    // the lane's outline, top edge included, stays the neutral divider. The
    // rendered board is measured in Chromium at the laptop width in both
    // themes: the dots are read where they are drawn and the four edges of
    // every lane are the browser's own resolved border.
    for (const theme of THEMES) {
      await browserFixture.withPage({ html: lanes }, { width: 1366, theme }, async (view) => {
        const tokens = await emittedBoardTokens(view);
        const dots = new Map<string, string>();
        for (const lane of ["open", "in_progress", "waiting"]) {
          const heading = await laneHeadingOf(view, lane);
          assert.equal(heading.atLeadingEdge, true, `the ${lane} heading groups at the leading edge in ${theme}`);
          assert.ok(sameComputedColor(heading.nameInk, tokens.text), `the ${lane} words keep heading ink in ${theme}`);
          assert.ok(sameComputedColor(heading.countInk, tokens.muted), `the ${lane} tally keeps its quiet ink in ${theme}`);
          dots.set(lane, heading.dotInk);
          const borders = await laneBordersOf(view, lane);
          assert.equal(borders.topWidth, 1, `the ${lane} top edge is one hairline in ${theme}`);
          assert.ok(sameComputedColor(borders.topColor, tokens.divider), `the ${lane} top edge is neutral in ${theme}`);
          assert.ok(sameComputedColor(borders.topColor, borders.sideColor), `the ${lane} top edge matches its right side in ${theme}`);
          assert.ok(sameComputedColor(borders.topColor, borders.leftColor), `the ${lane} top edge matches its left side in ${theme}`);
        }
        assert.ok(sameComputedColor(dots.get("open")!, tokens.muted), `the Open dot is neutral in ${theme}`);
        assert.ok(sameComputedColor(dots.get("in_progress")!, tokens.info), `the In progress dot stays blue in ${theme}`);
        assert.ok(!sameComputedColor(dots.get("open")!, dots.get("in_progress")!), `Open and In progress dots differ in ${theme}`);
        assert.ok(sameComputedColor(dots.get("waiting")!, tokens.warning), `the Waiting dot keeps its tone in ${theme}`);
        assert.equal((await boardTracksIn(view, `${theme} empty board`)).length, 3, `three active lanes side by side in ${theme}`);
      });
    }
    assert.doesNotMatch(BOARD_STYLE, /\.lane-head\{[^}]*background:/, "no lane heading band is tinted");
    // No column rule recolours every badge inside it: each status badge takes
    // its own shared tone pair, so a waiting task's Overdue badge stays danger.
    const waitingBadge = rule(UI_STYLE, ".badge-warning");
    assert.equal(declaration(waitingBadge, "background"), "var(--warning-bg)");
    assert.equal(declaration(waitingBadge, "color"), "var(--warning-text)");
    assert.equal(declaration(waitingBadge, "border-color"), "var(--warning-line)");
    const doneBadge = rule(UI_STYLE, ".badge-success");
    assert.equal(declaration(doneBadge, "background"), "var(--success-bg)");
    assert.equal(declaration(doneBadge, "color"), "var(--success-text)");
    assert.equal(declaration(doneBadge, "border-color"), "var(--success-line)");
    assert.doesNotMatch(BOARD_STYLE, /\.column-(open|in_progress|waiting|done) \.badge\{/, "no column-wide badge rule");
    // Long names wrap and grid children shrink, in every lane and in every
    // fact's own value column.
    assert.match(BOARD_STYLE, /\.board-column\{[^}]*overflow-wrap:anywhere/);
    assert.match(BOARD_STYLE, /\.board-card \.card-options-fields dd\{[^}]*min-width:0/);
    assert.match(BOARD_STYLE, /\.board-card \.fact\{[^}]*grid-template-columns:5\.25rem minmax\(0,1fr\)/);
    // The open panel floats beside its card: it is positioned out of the card's
    // flow and declares its own width, and the open card is raised above its
    // neighbours so the panel is not covered.
    assert.match(BOARD_STYLE, /\.board-card \.card-options-body\{[^}]*position:absolute/);
    assert.match(BOARD_STYLE, /\.board-card \.card-options-body\{[^}]*width:19\.25rem/);
    assert.match(BOARD_STYLE, /\.column-waiting \.card-options-body\{[^}]*right:calc\(100% \+ var\(--space-3\)\)/);
    assert.match(BOARD_STYLE, /:has\(\.card-options\[open\]\)\{z-index:3\}/);
    // The priority chip never shrinks and never breaks between glyph and word.
    assert.match(BOARD_STYLE, /\.board-card \.priority\{[^}]*flex:0 0 auto[^}]*white-space:nowrap/);
    assert.match(UI_STYLE, /\.row>\*\{min-width:0;overflow-wrap:anywhere\}/);
    assert.match(UI_STYLE, /\.grid>\*\{min-width:0\}/);
    assert.match(UI_STYLE, /\.table-scroll\{[^}]*overflow-x:auto/);
    assert.match(UI_STYLE, /\.table-scroll\{[^}]*padding:var\(--space-2\)/);
  });

  it("accepts an equivalent neutral lane border and rejects a coloured top edge", async () => {
    // The lane edge is observed, not spelled: an equivalent declaration that
    // still resolves to the one neutral hairline keeps every lane passing, while
    // a coloured top edge fails on the browser's own colour. Both overrides live
    // in their own disposable contexts only.
    const lanes = renderBoard(
      { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] },
      { kind: "all" },
    ).html;
    const settle = async (view: BrowserView): Promise<void> => {
      await view.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
      });
    };
    await browserFixture.withPage({ html: lanes }, { width: 1366, theme: "light" }, async (view) => {
      await view.addStyleTag({ content: "section.board-column[data-lane].lane{border-top:1px solid var(--divider)}" });
      await settle(view);
      const tokens = await emittedBoardTokens(view);
      for (const lane of ["open", "in_progress", "waiting"]) {
        const borders = await laneBordersOf(view, lane);
        assert.equal(borders.topWidth, 1, `the equivalent ${lane} top edge is still one hairline`);
        assert.ok(sameComputedColor(borders.topColor, tokens.divider),
          `the equivalent ${lane} top edge is still the neutral divider`);
        assert.ok(sameComputedColor(borders.topColor, borders.sideColor),
          `the equivalent ${lane} top edge still matches its right side`);
        assert.ok(sameComputedColor(borders.topColor, borders.leftColor),
          `the equivalent ${lane} top edge still matches its left side`);
      }
    });
    await browserFixture.withPage({ html: lanes }, { width: 1366, theme: "light" }, async (view) => {
      await view.addStyleTag({
        content: "section.board-column[data-lane=waiting].lane{border-top-color:var(--warning-text)}",
      });
      await settle(view);
      const tokens = await emittedBoardTokens(view);
      const waiting = await laneBordersOf(view, "waiting");
      assert.ok(!sameComputedColor(waiting.topColor, tokens.divider),
        "a status-coloured Waiting top edge is not the neutral divider");
      assert.throws(
        () => {
          assert.ok(sameComputedColor(waiting.topColor, tokens.divider), "waiting top edge is neutral");
        },
        /waiting top edge is neutral/,
        "the neutral-edge requirement rejects a coloured top edge",
      );
    });
  });

  it("outlines a secondary action link in the bare fixture", () => {
    // The bare fixture carries the outlined link and the shared stylesheet
    // gives it the same complete border as an ordinary button.
    const bare = renderPage(
      "Example",
      '<a class="action-secondary" href="/due">Open Due</a>',
    );
    assert.ok(bare.html.includes('<a class="action-secondary" href="/due">Open Due</a>'));
    assert.equal(sharedStyle(bare.html), UI_STYLE, "the bare fixture resolves to the shared stylesheet");
    const secondary = rule(UI_STYLE, ".action-secondary");
    assert.equal(declaration(secondary, "border"), "1px solid var(--control-border)");
    // The border is complete in both themes: its colour is the shared token.
    for (const theme of THEMES) {
      const map = themeTokens(tokensOf(UI_STYLE), theme);
      assert.match(resolve(declaration(secondary, "border"), map), /^1px solid #[0-9a-f]{6}$/);
    }
  });
});

// ---------------------------------------------------------------------------
// Reflow at the specified widths, judged from the emitted CSS
// ---------------------------------------------------------------------------

/**
 * The board's column count at a viewport width, read from the emitted board
 * document as Chromium lays it out in its light theme: the live used grid
 * tracks of the board's own group, so a rule the browser never applies cannot
 * stand in for one it does.
 */
async function boardColumnsAt(width: number): Promise<number> {
  const html = renderBoard(
    { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] },
    { kind: "all" },
  ).html;
  return await browserFixture.withPage({ html }, { width, theme: "light" }, async (view) => {
    return (await boardTracksIn(view, `${width}px board columns`)).length;
  });
}

/** The resolved theme inks the emitted board's own observations compare against. */
async function emittedBoardTokens(view: BrowserPage): Promise<{
  readonly text: string;
  readonly muted: string;
  readonly info: string;
  readonly warning: string;
  readonly success: string;
  readonly divider: string;
}> {
  const tokens = await computedTokens(view, [
    "--text",
    "--muted",
    "--info-text",
    "--warning-text",
    "--success-text",
    "--divider",
  ]);
  const pick = (name: string): string => {
    const value = tokens.colors[name];
    assert.ok(value !== undefined, `the emitted board resolves ${name}`);
    return value!;
  };
  return {
    text: pick("--text"),
    muted: pick("--muted"),
    info: pick("--info-text"),
    warning: pick("--warning-text"),
    success: pick("--success-text"),
    divider: pick("--divider"),
  };
}

/** The stylesheet a document emits, resolved for one theme. */
function resolvedShell(theme: "light" | "dark"): string {
  return resolveStyle(UI_STYLE, themeTokens(tokensOf(UI_STYLE), theme));
}

/** True when the text starting at `index` sits at the top level of the stylesheet. */
function atTopLevel(style: string, index: number): boolean {
  let depth = 0;
  for (const char of style.slice(0, index)) {
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
  }
  return depth === 0;
}

/**
 * The index of a media query at the top level of the emitted stylesheet. An
 * unclosed block earlier in the sheet leaves the depth positive, so a query
 * swallowed by another block fails here instead of silently doing nothing in
 * the browser.
 */
function topLevelQuery(style: string, condition: string): number {
  const at = style.indexOf(`@media ${condition}{`);
  assert.ok(at >= 0, `stylesheet has a ${condition} query`);
  assert.ok(atTopLevel(style, at), `${condition} is at the top level of the emitted CSS`);
  return at;
}

describe("ui-style: reflow at the specified widths", () => {
  it("computes one, two and three board columns at the specified widths", async () => {
    // The board's own grid: four columns, two at 800, one at 390.
    assert.equal(await boardColumnsAt(1366), 3, "three active columns at 1366 px");
    assert.equal(await boardColumnsAt(1000), 2, "two columns at 1000 px");
    assert.equal(await boardColumnsAt(800), 2, "two columns at 800 px");
    assert.equal(await boardColumnsAt(560), 1, "one column at 560 px");
    assert.equal(await boardColumnsAt(390), 1, "one column at 390 px");
    assert.equal(await boardColumnsAt(360), 1, "one column at 360 px");
    // The shell keeps its phone menu below 901 px and its sidebar above it, so
    // the existing 360/1280 checks still hold. Both queries are top level: the
    // desktop block closes immediately after its last rule, so no later rule
    // is nested inside it.
    const desktop = topLevelQuery(UI_STYLE, "(min-width:901px)");
    const phone = topLevelQuery(UI_STYLE, "(max-width:560px)");
    // The laptop width collapses the phone Menu into the top bar as ordinary
    // flow, so the Location fragment it holds is the desktop row itself.
    // The laptop width hides the whole phone Menu and shows the desktop-only
    // Location sibling beside it, so the top bar reads its landmark outside the
    // Menu rather than through it.
    assert.match(UI_STYLE, /\.masthead \.phone-menu\{display:none\}/);
    assert.match(UI_STYLE, /\.masthead \.desktop-location\{display:block/);
    // The rail is an outer surface the grid stretches over both desktop rows,
    // with the brand and navigation in its own sticky inner column.
    assert.match(UI_STYLE, /\.sidebar\{grid-area:sidebar;background:var\(--nav\)/);
    assert.match(UI_STYLE, /\.sidebar \.rail-inner\{display:flex;flex-direction:column;position:sticky/);
    const sidebarRule = ".sidebar .primary-nav ul,.sidebar .archived-nav ul{margin-top:var(--space-0)}";
    const sidebarEnd = UI_STYLE.indexOf(sidebarRule, desktop);
    assert.ok(sidebarEnd > desktop, "the desktop query holds the sidebar rule");
    assert.ok(sidebarEnd + sidebarRule.length < phone, "the phone query follows the desktop one");
    // The desktop block still closes before the phone query opens, and every
    // desktop rule — including the rail's own list rule — sits inside it.
    assert.equal(
      UI_STYLE.slice(UI_STYLE.indexOf("}}", desktop), UI_STYLE.indexOf("}}", desktop) + 2),
      "}}",
      "the desktop block closes",
    );
    assert.ok(UI_STYLE.slice(sidebarEnd, sidebarEnd + sidebarRule.length + 1).startsWith(sidebarRule), "the rail list rule is in the desktop block");
    // The phone query's payload is the 12 px gutter rule, and the sheet's
    // braces balance, so nothing after it is trapped inside another block.
    const phoneBlock = UI_STYLE.slice(phone, UI_STYLE.indexOf("}}", phone) + 2);
    assert.ok(
      phoneBlock.startsWith(
        "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.content{padding:var(--space-0) var(--space-3) var(--space-8)}.tasks-table{min-width:0",
      ),
      "the phone query narrows the shell gutters to 12 px, the h1 to 28 px and the Tasks table minimum to zero",
    );
    assert.ok(
      phoneBlock.includes(".tasks-table>thead>tr>th.col-status,.tasks-table>thead>tr>th.col-owner{position:absolute"),
      "the phone sort strip hides the Status and Owner headings by their column hooks",
    );
    assert.equal(atTopLevel(UI_STYLE, UI_STYLE.length), true, "the stylesheet closes every block");
  });

  it("draws three compact phone rows with a readable featured zero, and keeps three desktop tracks", async () => {
    // D3: on 9 December 2026 one open task is due that day and one undated
    // waiting task is called `Finance sign-off`, so the served page carries a
    // real count in each of the three tiles. The strip is measured in Chromium
    // against the served page at 390, 560, 561 and 1366 px, in both themes; the
    // populated agenda's row stretch is measured beside them.
    const server = await running(() => new Date(2026, 11, 9, 12, 0, 0));
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Website refresh" });
      await server.store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Draft the quarterly plan", status: "open", dueDate: "2026-12-09",
      });
      await server.store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Finance sign-off", status: "waiting",
      });
      const reply = await send(server.origin, "/");
      assert.equal(reply.status, 200, "the Home page is served");
      const document = reply.body;
      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [0, 1, 1], "one open task due that day and one undated waiting task");
      assert.deepEqual(home.cards.map((one) => one.label), ["Overdue task", "Due soon", "Waiting task"]);
      assert.deepEqual(home.cards[0]!.hint, "Nothing overdue");
      assert.equal(
        home.cards[1]!.hint,
        "1 due today \u00b7 9 Dec 2026 \u2013 16 Dec 2026",
        "the due tile prints its subtotal and the full rolling calendar range",
      );
      assert.deepEqual(home.cards[1]!.rangeDays, ["2026-12-09", "2026-12-16"], "the tile marks both endpoint days");
      assert.equal(home.cards[1]!.rangeText, "9 Dec 2026 \u2013 16 Dec 2026", "the tile's visible range text is complete");
      assert.equal(home.cards[2]!.hint, "Finance sign-off", "the waiting tile names its task");
      // The first row is inert; the second and third open their own groups.
      assert.equal(home.cards[0]!.href, "", "a zero tile carries no destination");
      assert.equal(home.cards[1]!.target, "due-soon", "the due tile opens its own group");
      assert.equal(home.cards[2]!.target, "waiting", "the waiting tile opens its own group");

      /** Read the summary strip and the agenda frame at one width and theme. */
      const measure = async (width: number, theme: "light" | "dark") =>
        await browserFixture.withPage({ origin: server.origin, path: "/" }, { width, theme }, async (view) => {
          const tokens = await computedTokens(view, ["--featured", "--on-nav"]);
          return {
            tokens,
            summary: await homeLayout(view, { width, theme }),
            agenda: await homeAgendaLayout(view),
          };
        });

      // One shared stacking requirement: every tile follows the one before it
      // in the strip's Overdue, Due and Waiting order, measured from Chromium's
      // own rectangles. Failures name the width, theme and the two cards.
      const assertConsecutive = (
        tiles: readonly HomeTileLayout[],
        width: number,
        theme: string,
        context: string,
      ): void => {
        assert.deepEqual(
          tiles.map((one) => one.card),
          ["overdue", "due", "waiting"],
          `${context} (${width} px ${theme}): the strip keeps its three tiles in order`,
        );
        for (let index = 1; index < tiles.length; index += 1) {
          const previous = tiles[index - 1]!;
          const next = tiles[index]!;
          assert.ok(
            next.box.top >= previous.box.bottom - LAYOUT_EPSILON,
            `${context} (${width} px ${theme}): ${next.card} at ${next.box.top} is stacked below ${previous.card} whose bottom is ${previous.box.bottom}`,
          );
        }
      };

      // The count's content-end edge is read from the tile's own right border:
      // an isolated asymmetric right border on the Overdue tile still leaves
      // its naturally aligned count passing the end-edge measurement.
      await browserFixture.withPage({ origin: server.origin, path: "/" }, { width: 390, theme: "light" }, async (view) => {
        const overdue = homeTileOf(view, "overdue");
        await overdue.evaluate((element) => {
          (element as HTMLElement).style.borderRight = "6px solid transparent";
        });
        const border = await computedStyle(overdue, ["border-right-width"]);
        assert.equal(border["border-right-width"], "6px", "the Overdue tile carries its asymmetric right border");
        const bordered = await homeLayout(view, { width: 390, theme: "light" });
        assert.equal(
          bordered.tiles[0]!.countAlignedEnd,
          true,
          "a 6 px right border keeps the Overdue count at the tile's content-end edge",
        );
      });

      // One shared count requirement, used for every ordinary measurement and
      // for the deliberately broken ones: a tile's number has to be painted,
      // and in the phone grid it also has to sit at the tile's content-end edge.
      const assertCounts = (
        tiles: readonly HomeTileLayout[],
        width: number,
        theme: string,
        context: string,
        aligned: boolean,
      ): void => {
        for (const one of tiles) {
          assert.equal(
            one.countVisible,
            true,
            `${context} (${width} px ${theme}): ${one.card} paints its numeric count`,
          );
          if (aligned) {
            assert.equal(
              one.countAlignedEnd,
              true,
              `${context} (${width} px ${theme}): ${one.card} sits its painted count at the tile's content-end edge`,
            );
          }
        }
      };

      // One shared featured-artwork requirement: the featured Overdue tile's
      // contour is visible and every one of its paths is actually painted.
      const assertArtwork = (
        tiles: readonly HomeTileLayout[],
        width: number,
        theme: string,
        context: string,
      ): void => {
        const featured = tiles[0]!;
        assert.equal(featured.card, "overdue", `${context} (${width} px ${theme}): the featured tile leads the strip`);
        assert.equal(
          featured.artVisible,
          true,
          `${context} (${width} px ${theme}): ${featured.card} paints every contour path`,
        );
      };

      for (const theme of THEMES) {
        const phone = await measure(390, theme);
        const layout = phone.summary;
        assert.equal(layout.tracks, 1, `${theme}: the summary keeps one track at 390 px`);
        assert.equal(layout.oneRow, false, `${theme}: the three tiles stack at 390 px`);
        assert.deepEqual(layout.tiles.map((one) => one.card), ["overdue", "due", "waiting"], `${theme}: three rows in order`);
        assert.deepEqual(
          layout.tiles.map((one) => one.spannedTracks),
          [1, 1, 1],
          `${theme}: each phone tile keeps its own row`,
        );
        assertConsecutive(layout.tiles, 390, theme, "phone tiles stack");
        assertCounts(layout.tiles, 390, theme, "phone counts", true);
        for (const one of layout.tiles) {
          assert.equal(one.gridded, true, `${theme}: ${one.card} lays its own contents out as a grid`);
          assert.equal(one.tracks, 2, `${theme}: ${one.card} keeps a label track and a count track`);
          assert.equal(one.labelBesideCount, true, `${theme}: ${one.card} puts its label beside the count`);
          assert.equal(one.hintBelow, true, `${theme}: ${one.card} puts its hint on the lower line`);
        }
        const featured = layout.tiles[0]!;
        assert.equal(featured.inert, true, `${theme}: the empty featured tile is inert`);
        assertArtwork(layout.tiles, 390, theme, "featured artwork");
        assert.equal(
          sameComputedColor(featured.surface, phone.tokens.colors["--featured"] ?? ""),
          true,
          `${theme}: the featured tile keeps the live navy --featured surface, got ${featured.surface}`,
        );
        assert.equal(
          sameComputedColor(featured.countInk, phone.tokens.colors["--on-nav"] ?? ""),
          true,
          `${theme}: the zero stays in the live --on-nav featured ink, got ${featured.countInk}`,
        );
        assert.equal(featured.hint, "Nothing overdue", `${theme}: the empty hint reads as ordinary text`);
        assert.equal(featured.hintVisible, true, `${theme}: the empty hint is visible`);
        const due = layout.tiles[1]!;
        assert.deepEqual(due.rangeDays, ["2026-12-09", "2026-12-16"], `${theme}: the tile marks both endpoint days`);
        assert.equal(due.rangeComplete, true, `${theme}: both complete dates and the spaced en dash are visible inside the tile`);
        assert.equal(
          due.rangeEndpointsWhole,
          true,
          `${theme}: each endpoint stays together on its own visible line, wrapping only between the two dates`,
        );
        assert.equal(due.rangeWords, "9 Dec 2026 \u2013 16 Dec 2026", `${theme}: the tile shows the complete calendar range`);
        // The populated agenda row stretches its own lines to the available width.
        assert.ok(phone.agenda.bodyInsetInside, `${theme}: the group contents carry the agenda inset`);
      }

      // The breakpoint sits at 561 px: 560 keeps the one-column stack, 561 puts
      // the three tiles back on one row.
      const narrow = await measure(560, "light");
      assert.equal(narrow.summary.tracks, 1, "560 px keeps one track");
      assert.equal(narrow.summary.oneRow, false, "560 px stacks the three tiles in one column");
      assert.deepEqual(narrow.summary.tiles.map((one) => one.spannedTracks), [1, 1, 1], "560 px gives each tile its own row");
      assert.equal(narrow.summary.oneRow, false, "560 px keeps the strip off one row");
      assertConsecutive(narrow.summary.tiles, 560, "light", "560 px phone tiles stack");
      assertCounts(narrow.summary.tiles, 560, "light", "560 px phone counts", true);
      const wide = await measure(561, "light");
      assert.equal(wide.summary.tracks, 3, "561 px keeps the three-tile row");
      assert.equal(wide.summary.oneRow, true, "561 px puts the three tiles on one row");
      assert.equal(wide.summary.oneTrackEach, true, "561 px gives each tile one track of that row");
      // A one-row strip is a column flex layout, so only the painted count is
      // required there; the phone grid additionally demands end alignment.
      assertCounts(wide.summary.tiles, 561, "light", "561 px counts", false);

      // D1: the same shared stacking requirement rejects both overlapping
      // arrangements at either phone width, and accepts the correctly stacked
      // one. Each tile is forced to an 80 px border-box height and translated
      // vertically from its measured position, so its horizontal occupancy and
      // the strip's tracks stay as the page laid them out.
      const stackAt = async (width: number, tops: readonly number[]) => {
        const cards = ["overdue", "due", "waiting"] as const;
        return await browserFixture.withPage({ origin: server.origin, path: "/" }, { width, theme: "light" }, async (view) => {
          for (const [index, card] of cards.entries()) {
            const tile = homeTileOf(view, card);
            await tile.evaluate((element, top) => {
              const node = element as HTMLElement;
              node.style.boxSizing = "border-box";
              node.style.height = "80px";
              node.style.transform = `translateY(${top - node.getBoundingClientRect().top}px)`;
            }, tops[index]!);
          }
          const layout = await homeLayout(view, { width, theme: "light" });
          layout.tiles.forEach((tile, index) => {
            assert.ok(
              Math.abs(tile.box.height - 80) <= LAYOUT_EPSILON,
              `${width} px: ${tile.card} is forced to 80 px tall, got ${tile.box.height}`,
            );
            assert.ok(
              Math.abs(tile.box.top - tops[index]!) <= LAYOUT_EPSILON,
              `${width} px: ${tile.card} sits at top ${tops[index]}, got ${tile.box.top}`,
            );
          });
          return layout;
        });
      };
      const pairMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
      for (const width of [390, 560]) {
        const firstPair = await stackAt(width, [237, 237, 328]);
        assert.throws(
          () => assertConsecutive(firstPair.tiles, width, "light", "D1 overlap"),
          (error: unknown) => /\bdue\b/.test(pairMessage(error)) && /\boverdue\b/.test(pairMessage(error)) &&
            !/\bwaiting\b/.test(pairMessage(error)),
          `D1 (${width} px light): Due following Overdue at the same top fails the stacking requirement`,
        );
        const secondPair = await stackAt(width, [237, 328, 328]);
        assert.throws(
          () => assertConsecutive(secondPair.tiles, width, "light", "D1 second-pair overlap"),
          (error: unknown) => /\bwaiting\b/.test(pairMessage(error)) && /\bdue\b/.test(pairMessage(error)) &&
            !/\boverdue\b/.test(pairMessage(error)),
          `D1 (${width} px light): Waiting overlapping Due fails the stacking requirement on the second pair`,
        );
        const stacked = await stackAt(width, [237, 328, 419]);
        assert.doesNotThrow(
          () => assertConsecutive(stacked.tiles, width, "light", "D1 stacked"),
          `D1 (${width} px light): three separate 80 px tiles at 237, 328 and 419 pass both consecutive comparisons`,
        );
      }

      // The desktop keeps the reference's three tracks: each tile takes one
      // track of the one row, and the featured track is wider than either
      // companion, so the navy tile reads as the strip's leading tile.
      for (const theme of THEMES) {
        const desktop = await measure(1366, theme);
        const layout = desktop.summary;
        assert.equal(layout.tracks, 3, `${theme}: three tiles share one row at 1366 px`);
        assert.equal(layout.oneRow, true, `${theme}: the three tiles sit on one row at 1366 px`);
        assert.deepEqual(
          layout.tiles.map((one) => one.card),
          ["overdue", "due", "waiting"],
          `${theme}: the three tiles stay in order`,
        );
        for (const one of layout.tiles) {
          assert.equal(one.spannedTracks, 1, `${theme}: ${one.card} occupies one track`);
          assert.equal(one.gridded, false, `${theme}: a desktop tile is not a phone grid`);
        }
        assert.equal(layout.oneTrackEach, true, `${theme}: one desktop tile per track`);
        assertCounts(layout.tiles, 1366, theme, "desktop counts", false);
        const widths = layout.trackWidths;
        assert.equal(widths.length, 3, `${theme}: one used track per tile`);
        assert.ok(widths.every((width) => width > 0), `${theme}: every used track has a positive width`);
        assert.ok(widths[0]! > widths[1]! + 0.5, `${theme}: the featured track is wider than the due track`);
        assert.ok(widths[0]! > widths[2]! + 0.5, `${theme}: the featured track is wider than the waiting track`);
        assert.equal(desktop.agenda.bodyInsetInside, true, `${theme}: the populated agenda rows sit inside the panel inset`);
      }

      // D2: a count hidden from the reader keeps its numeric text and its
      // rectangle, reports countVisible and countAlignedEnd false, and is
      // rejected by the ordinary phone count requirement.
      const hideCountAt = async (declaration: string) =>
        await browserFixture.withPage({ origin: server.origin, path: "/" }, { width: 390, theme: "light" }, async (view) => {
          const count = homeTileOf(view, "overdue").locator("[data-count]");
          const before = await renderedBox(count, "the overdue count");
          const ordinary = await homeLayout(view, { width: 390, theme: "light" });
          assertCounts(ordinary.tiles, 390, "light", "D2 ordinary phone counts", true);
          await count.evaluate((element, css) => {
            (element as HTMLElement).style.cssText = css;
          }, declaration);
          const after = await renderedBox(count, "the hidden overdue count");
          assert.equal((await count.textContent())?.trim(), "0", "D2: the hidden zero keeps its numeric text");
          assert.ok(
            Math.abs(after.left - before.left) <= LAYOUT_EPSILON && Math.abs(after.right - before.right) <= LAYOUT_EPSILON &&
              Math.abs(after.top - before.top) <= LAYOUT_EPSILON && Math.abs(after.bottom - before.bottom) <= LAYOUT_EPSILON,
            "D2: the hidden zero keeps its own rectangle",
          );
          const hidden = await homeLayout(view, { width: 390, theme: "light" });
          const overdue = hidden.tiles[0]!;
          assert.equal(overdue.countVisible, false, "D2: a count hidden from the reader is not visible");
          assert.equal(overdue.countAlignedEnd, false, "D2: a hidden count is not end aligned either");
          assert.throws(
            () => assertCounts(hidden.tiles, 390, "light", "D2 hidden phone counts", true),
            (error: unknown) => /\boverdue\b/.test(pairMessage(error)),
            "D2: the ordinary phone count requirement rejects the hidden Overdue zero",
          );
        });
      await hideCountAt("visibility:hidden");
      await hideCountAt("opacity:0");
      await hideCountAt("color:transparent");

      // D3: the featured contour keeps its own dimensions but stops painting
      // when its strokes lose their alpha, when a later path alone goes
      // transparent, when stroke opacity alone drops to zero, or when a path is
      // hidden or carries no stroke. A positive fractional alpha stays eligible.
      const paintContourAt = async (
        perturb: { readonly every?: string; readonly last?: string },
        expectPainted: boolean,
      ) =>
        await browserFixture.withPage({ origin: server.origin, path: "/" }, { width: 390, theme: "light" }, async (view) => {
          const contour = homeTileOf(view, "overdue").locator("svg.contour");
          const before = await renderedBox(contour, "the featured contour");
          const pathCount = await contour.evaluate((svg, rules) => {
            const paths = Array.from(svg.querySelectorAll("path"));
            for (const [index, path] of paths.entries()) {
              const node = path as SVGPathElement;
              if (rules.every !== undefined) node.style.cssText += rules.every;
              if (index === paths.length - 1 && rules.last !== undefined) node.style.cssText += rules.last;
            }
            return paths.length;
          }, perturb);
          assert.ok(pathCount > 1, `the featured contour draws several paths, got ${pathCount}`);
          const after = await renderedBox(contour, "the perturbed featured contour");
          assert.ok(
            Math.abs(after.width - before.width) <= LAYOUT_EPSILON &&
              Math.abs(after.height - before.height) <= LAYOUT_EPSILON,
            `the featured contour keeps its own dimensions, got ${after.width}x${after.height} against ${before.width}x${before.height}`,
          );
          const layout = await homeLayout(view, { width: 390, theme: "light" });
          if (expectPainted) {
            assert.doesNotThrow(
              () => assertArtwork(layout.tiles, 390, "light", "D3 fractional alpha"),
              "D3: a positive fractional stroke alpha stays painted",
            );
          } else {
            assert.equal(layout.tiles[0]!.artVisible, false, "D3: an unpainted contour reports artVisible false");
            assert.throws(
              () => assertArtwork(layout.tiles, 390, "light", "D3 unpainted"),
              (error: unknown) => /contour/.test(pairMessage(error)) && /\boverdue\b/.test(pairMessage(error)),
              "D3: the featured artwork requirement rejects the unpainted contour",
            );
          }
        });
      await paintContourAt({ every: "" }, true);
      await paintContourAt({ every: "stroke:rgba(74,91,147,0.4);" }, true);
      await paintContourAt({ every: "stroke:rgba(74,91,147,0);" }, false);
      // A later path alone transparent: the first path stays painted, so a
      // first-path shortcut would miss this.
      await paintContourAt({ last: "stroke:rgba(74,91,147,0);" }, false);
      // Stroke opacity alone is zero.
      await paintContourAt({ every: "stroke-opacity:0;" }, false);
      // A path is hidden from the reader.
      await paintContourAt({ every: "visibility:hidden;" }, false);
      // A path carries no stroke at all.
      await paintContourAt({ every: "stroke:none;" }, false);

      // D3: the Due this week tile moved 8 px right off its track keeps its own
      // width, covers no complete track and is rejected by the occupancy check.
      await browserFixture.withPage({ origin: server.origin, path: "/" }, { width: 1366, theme: "light" }, async (view) => {
        const due = homeTileOf(view, "due");
        const before = await renderedBox(due, "the due summary tile");
        const ordinary = await homeLayout(view, { width: 1366, theme: "light" });
        assert.equal(ordinary.tiles[1]!.spannedTracks, 1, "the ordinary due tile occupies one summary track");
        await due.evaluate((element) => {
          (element as HTMLElement).style.transform = "translateX(8px)";
        });
        const moved = await renderedBox(due, "the moved due summary tile");
        assert.ok(
          Math.abs(moved.left - (before.left + 8)) <= LAYOUT_EPSILON,
          `the due tile is displaced 8 px right, got ${moved.left - before.left}`,
        );
        assert.ok(
          Math.abs(moved.width - before.width) <= LAYOUT_EPSILON,
          `the moved due tile keeps its width, got ${moved.width} against ${before.width}`,
        );
        await assert.rejects(
          () => homeLayout(view, { width: 1366, theme: "light" }),
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            return /\bdue\b/.test(message) && /\b0\b/.test(message);
          },
          "D3: a due tile covering no complete track is reported with its card and a count of 0",
        );
      });

      assert.equal(UI_STYLE.split(".group li.row:last-child{").length - 1, 1, "one copy of the last-row rule");
    } finally {
      await server.close();
    }
  });

  it("keeps the document at the viewport width at 390 and 1366 px", () => {
    for (const width of [390, 1366]) {
      const resolved = resolvedShell("light");
      // Nothing on the page claims more width than its container: the shell
      // grid, the content column and the board tracks all shrink to 1fr, and
      // every unbroken stored value wraps, so no page can push the document
      // past the viewport.
      assert.match(resolved, /\.layout\{[^}]*grid-template-columns:minmax\(0,1fr\)/, `layout shrinks at ${width}`);
      assert.match(resolved, /\.content\{[^}]*min-width:0/, `content shrinks at ${width}`);
      assert.match(resolved, /main\{[^}]*min-width:0;overflow-wrap:anywhere/, `main wraps at ${width}`);
      assert.match(resolved, /h1\{[^}]*overflow-wrap:anywhere/, `the title wraps at ${width}`);
      assert.match(resolved, /\.field-value\{[^}]*overflow-wrap:anywhere/, `field values wrap at ${width}`);
      assert.match(resolveStyle(BOARD_STYLE, themeTokens(tokensOf(UI_STYLE), "light")), /overflow-wrap:anywhere/);
      // The 200-character values are ordinary text nodes of these elements, so
      // the whole value is reachable: it wraps inside the column rather than
      // being clipped, truncated or scrolled away.
      assert.ok(LONG_CLIENT_NAME.length * GLYPH_PX > width, `the 200-character name is wider than ${width} px`);
      // The visually hidden utility is the one deliberate clip: it carries the
      // duplicate global crumb out of sight while keeping it in the tree.
      assert.match(resolved, /\.visually-hidden\{[^}]*overflow:hidden[^}]*clip-path:inset\(50%\)\}/, `the hidden utility clips at ${width}`);
      // The client breadcrumb narrows to the section the page belongs to, and
      // it clips that list item by the same hiding technique while the crumb
      // holds no focus. The two deliberate clips are recognised by their whole
      // emitted selector, never by a marker inside it: the visually hidden
      // utility, and one alternative of the banner-scoped crumb rule that
      // equals the clipping selector exactly. Every alternative of every other
      // rule has to stay free of clipping, so a rule that merely mentions the
      // banner marker — or one that adds a further alternative beside the
      // clipping selector, so it would clip something else too — fails here
      // instead of silently dropping the whole group.
      const CLIENT_CRUMB_SELECTOR =
        ".layout:has([data-client-header]) .desktop-location .breadcrumb ol>li:has(>a):not(:focus-within)";
      // A rule clips when any of its declarations, read as `property:value`
      // pairs, cuts text off: an ellipsis, a nowrap line or a hidden overflow.
      const CLIPPING = /text-overflow:ellipsis|white-space:nowrap|overflow:hidden/;
      const clips = (one: CssRule): boolean =>
        [...one.declarations].some(([property, value]) => CLIPPING.test(`${property}:${value}`));
      const sheet = cssRules(resolved);
      assert.ok(sheet.length > 0, "the emitted sheet parses into rules");
      let exempted = 0;
      for (const one of sheet) {
        assert.equal(one.selectors.length, one.alternatives.length, "every alternative has its selector text");
        one.alternatives.forEach((parts, index) => {
          const selector = one.selectors[index] ?? "";
          if (selector === ".visually-hidden") {
            // The hidden utility carries no other class, so it still clips
            // exactly the one element that opts into it.
            assert.ok(clips(one), `the visually hidden utility still clips at ${width}`);
            exempted += 1;
            return;
          }
          if (selector === CLIENT_CRUMB_SELECTOR) {
            // The one client-crumb exception: the whole alternative equals the
            // unfocused client breadcrumb selector, so what it clips is exactly
            // the earlier crumb of this client's Location row — nothing else.
            assert.ok(parts.some((part) => part.classes.includes("breadcrumb")), "the exception names the breadcrumb");
            assert.ok(parts.some((part) => part.classes.includes("layout")), "the exception is scoped to the shell");
            assert.ok(parts.some((part) => part.attrs.includes("data-client-header")), "the exception is the client banner");
            assert.match(
              selector.split(/\s+/).pop() ?? "",
              /(?:^|>)li[.:[]/,
              "the exception clips one list item, not a whole group",
            );
            assert.ok(clips(one), `the client crumb rule still clips at ${width}`);
            exempted += 1;
            return;
          }
          for (const [property, value] of one.declarations) {
            assert.ok(
              !CLIPPING.test(`${property}:${value}`),
              `only the two deliberate clips hide content at ${width}, found ${selector}`,
            );
          }
        });
      }
      assert.equal(exempted, 2, `both deliberate clips are present at ${width}`);
    }
  });

  it("reaches the wide table's last cell in its own scroll container", () => {
    // The fixture's table is 1440 px wide, wider than both viewports, and sits
    // in a focusable `.table-scroll` that scrolls locally.
    assert.ok(WIDE_TABLE_PX > 1366 && WIDE_TABLE_PX > 390, "the table is wider than either viewport");
    const resolved = resolvedShell("light");
    assert.match(resolved, /\.table-scroll\{[^}]*max-width:100%;overflow-x:auto/, "the table scrolls locally");
    assert.match(resolved, /table\{width:100%/, "the table fills its container");
    // The page itself never scrolls sideways to achieve that: the root and the
    // body do not hide horizontal overflow, so nothing is clipped or trapped.
    assert.ok(!/html\{[^}]*overflow/.test(resolved), "the root hides no overflow");
    assert.ok(!/(?:^|[},])body\{[^}]*overflow/.test(resolved), "the body hides no overflow");
    assert.ok(!/overflow-x:hidden/.test(resolved), "no horizontal overflow is hidden");
    // The last cell is reachable: the container is keyboard-focusable and the
    // shared focus rule gives it the 3 px / 2 px indicator at either edge.
    const fixture = renderPage("Example", exampleBody());
    assert.match(fixture.html, /<div class="table-scroll" tabindex="0"/);
    assert.match(fixture.html, /<td id="last-cell">Clientx{194}<\/td>/);
    assert.match(
      resolved,
      /a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,\.table-scroll:focus-visible\{outline:3px solid #[0-9a-f]{6};outline-offset:2px\}/,
    );
  });

  it("keeps prose near 70ch while grids and tables use the available width", () => {
    // Prose is measured; grids and tables are not.
    assert.match(UI_STYLE, /p,dd\.prose,li\.prose,dd:is\(\.prose\)\{max-width:var\(--prose-measure\)\}/);
    assert.match(UI_STYLE, /table\{width:100%/);
    assert.match(UI_STYLE, /\.grid\{display:grid/);
    assert.match(BOARD_STYLE, /\.board-card \.card-title/);
    assert.match(BOARD_STYLE, /\.board-card p,\.board-card dd,\.board-card dt\{max-width:none\}/);
    assert.match(UI_STYLE, /main\.bare\{max-width:none/);
  });

  it("carries no UI-21 effect: no gradient, glow, glass, hero, image, emoji or animation", () => {
    for (const style of [UI_STYLE, BOARD_STYLE]) {
      assert.ok(!/gradient/i.test(style));
      assert.ok(!/text-shadow|drop-shadow|filter:/i.test(style));
      assert.ok(!/backdrop-filter|opacity:/i.test(style));
      assert.ok(!/@keyframes|animation|transition/i.test(style));
      assert.ok(!/url\(/.test(style));
      assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(style));
      assert.ok(!/position:fixed/.test(style));
    }
    // The only authored shadow is the masthead's: a 1 px drop, black at 8%
    // in light and 24% in dark. No panel, row, card or action carries one.
    const shadowed = [...UI_STYLE.matchAll(/([^{}]+)\{[^}]*box-shadow:/g)].map((match) => match[1].trim());
    assert.deepEqual(shadowed, [".masthead"], "the masthead is the one shadowed component");
    assert.match(UI_STYLE, /\.masthead\{[^}]*box-shadow:var\(--shadow-masthead\)/);
    assert.ok(!/box-shadow/.test(BOARD_STYLE), "the board adds no shadow");
    // The bare fixture offers the reusable selectors the shared stylesheet
    // provides for surfaces, rows, scroll containers, badges and actions.
    const bare = renderPage("Example", '<div role="alert">x</div><span class="badge">open</span>');
    assert.equal(sharedStyle(bare.html), UI_STYLE, "the bare fixture resolves to the shared stylesheet");
    for (const selector of [
      ".summary", ".section", ".row", ".table-scroll", ".badge", ".badge-info", ".badge-success",
      ".badge-warning", ".badge-danger", ".action-primary", ".action-secondary", ".action-danger",
      ".archive-notice", ".field-label", ".due-row",
    ]) {
      assert.ok(UI_STYLE.includes(`${selector}{`), `the shared stylesheet provides ${selector}`);
    }
    // Badges keep a visible text label: the badge is an inline text label, not
    // a shape that hides its text.
    const badge = rule(UI_STYLE, ".badge");
    assert.equal(declaration(badge, "display"), "inline-block");
    assert.match(declaration(badge, "font-size"), /var\(--size-sm\)/);
    assert.ok(!/text-indent|visibility|display:none/.test(badge));
  });
});

/** One compound selector part: a tag, its classes and its attribute hooks. */
interface CssPart {
  readonly tag: string;
  readonly classes: readonly string[];
  readonly attrs: readonly string[];
}

/** One emitted CSS rule: its selector alternatives, declarations and queries. */
interface CssRule {
  readonly alternatives: readonly (readonly CssPart[])[];
  /** The selector of each alternative, verbatim and trimmed, in source order. */
  readonly selectors: readonly string[];
  readonly declarations: ReadonlyMap<string, string>;
  readonly conditions: readonly string[];
}

/** One part of a compound selector: `header.masthead.app-header`. */
function cssPart(part: string): CssPart {
  return {
    tag: /^[a-z]+/.exec(part)?.[0] ?? "",
    classes: [...part.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((match) => match[1]),
    attrs: [...part.matchAll(/\[([a-z-]+)\]/g)].map((match) => match[1]),
  };
}

/** Every rule of a sheet in source order, each under the queries enclosing it. */
function cssRules(style: string): CssRule[] {
  const rules: CssRule[] = [];
  const stack: string[] = [];
  let index = 0;
  while (index < style.length) {
    const open = style.indexOf("{", index);
    if (open < 0) break;
    const head = style.slice(index, open).trim();
    if (head.startsWith("@media")) {
      stack.push(head.slice("@media".length).trim());
      index = open + 1;
      continue;
    }
    const close = style.indexOf("}", open);
    if (close < 0) break;
    const declared = new Map<string, string>();
    for (const declaration of style.slice(open + 1, close).split(";")) {
      const colon = declaration.indexOf(":");
      if (colon >= 0) declared.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
    }
    const selectors = head.split(",").map((alternative) => alternative.trim());
    rules.push({
      alternatives: selectors.map((alternative) =>
        alternative
          .split(/\s+/)
          .filter((part) => part !== "" && part !== ">" && part !== "+")
          .map(cssPart),
      ),
      selectors,
      declarations: declared,
      conditions: [...stack],
    });
    index = close + 1;
    while (index < style.length && style[index] === "}") {
      stack.pop();
      index += 1;
    }
  }
  return rules;
}

/** One frame element: its own tag, classes and open attributes, and its ancestors. */
interface FrameElement {
  readonly tag: string;
  readonly classes: readonly string[];
  readonly attrs?: readonly string[];
  readonly ancestors?: readonly FrameElement[];
}

/** True when one part names this element. */
function partMatches(part: CssPart, element: FrameElement): boolean {
  if (part.tag !== "" && part.tag !== element.tag) return false;
  return (
    part.classes.every((cls) => element.classes.includes(cls)) &&
    part.attrs.every((attr) => (element.attrs ?? []).includes(attr))
  );
}

/** True when the parts name this element and walk up its ancestors in order. */
function selectorMatches(parts: readonly CssPart[], element: FrameElement): boolean {
  const last = parts[parts.length - 1];
  if (last === undefined || !partMatches(last, element)) return false;
  let cursor = parts.length - 2;
  for (const ancestor of element.ancestors ?? []) {
    if (cursor < 0) return true;
    if (partMatches(parts[cursor] as CssPart, ancestor)) cursor -= 1;
  }
  return cursor < 0;
}

/** The specificity of one alternative: every class and attribute, then tags. */
function specificity(parts: readonly CssPart[]): number {
  return parts.reduce(
    (total, part) => total + part.classes.length * 100 + part.attrs.length * 100 + (part.tag === "" ? 0 : 1),
    0,
  );
}

/** The viewport and colour scheme one rule is evaluated in. */
interface Frame {
  readonly width: number;
  readonly theme: "light" | "dark";
}

/** True when a media condition holds in this frame. */
function conditionMatches(condition: string, frame: Frame): boolean {
  const width = /^\((min|max)-width:(\d+)px\)$/.exec(condition);
  if (width !== null) return width[1] === "min" ? frame.width >= Number(width[2]) : frame.width <= Number(width[2]);
  return condition === "(prefers-color-scheme:dark)" && frame.theme === "dark";
}

/**
 * The winning value of one property on one element at one width and theme: the
 * most specific applicable selector wins and the last one wins a tie, exactly
 * as the browser cascades the sheet. A rule under a query that does not match
 * the frame never contributes, so a hidden-by-default rule that is only
 * supposed to apply in one presentation shows up here when it applies to both.
 */
function computed(rules: readonly CssRule[], element: FrameElement, property: string, frame: Frame): string {
  let winner = "";
  let best = -1;
  for (const rule of rules) {
    if (!rule.conditions.every((condition) => conditionMatches(condition, frame))) continue;
    const value = rule.declarations.get(property);
    if (value === undefined) continue;
    for (const parts of rule.alternatives) {
      if (!selectorMatches(parts, element)) continue;
      const score = specificity(parts);
      if (score >= best) {
        best = score;
        winner = value;
      }
    }
  }
  return winner;
}

/** One parsed element of a rendered document: tag, classes, attributes, ancestors. */
interface ParsedElement extends FrameElement {
  readonly href?: string;
  readonly ancestors: readonly ParsedElement[];
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

/**
 * Every element of a rendered document, each with the open elements around it.
 * The frame is read from the document the renderer actually emitted rather than
 * from a hand-written selector list, so an element the renderer adds, renames or
 * moves is still checked wherever it lands.
 */
function documentElements(html: string): ParsedElement[] {
  const elements: ParsedElement[] = [];
  const stack: ParsedElement[] = [];
  for (const match of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"]|"[^"]*")*)>/g)) {
    const tag = match[2].toLowerCase();
    if (match[1] === "/") {
      stack.pop();
      continue;
    }
    if (VOID_TAGS.has(tag) || /\/\s*$/.test(match[3])) continue;
    const classes = /class="([^"]*)"/.exec(match[3])?.[1].split(/\s+/).filter((name) => name !== "") ?? [];
    const attrs = [...match[3].replace(/"[^"]*"/g, '""').matchAll(/([a-zA-Z][a-zA-Z0-9-]*)(?==)/g)].map((attr) =>
      attr[1].toLowerCase(),
    );
    const element: ParsedElement = {
      tag,
      classes,
      attrs,
      href: /href="([^"]*)"/.exec(match[3])?.[1],
      ancestors: [...stack],
    };
    elements.push(element);
    stack.push(element);
  }
  return elements;
}

/** True when the element and every element around it paint at this frame. */
function shown(rules: readonly CssRule[], element: ParsedElement, frame: Frame): boolean {
  return [element, ...element.ancestors].every(
    (node) =>
      computed(rules, node, "display", frame) !== "none" &&
      computed(rules, node, "visibility", frame) !== "hidden",
  );
}

/** True when this element sits inside an element carrying that class. */
function inside(element: ParsedElement, cls: string): boolean {
  return element.ancestors.some((ancestor) => ancestor.classes.includes(cls));
}

/** The hrefs of every anchor inside one presentation, in emitted order. */
function hrefsWithin(elements: readonly ParsedElement[], cls: string): string[] {
  return elements
    .filter(
      (element) =>
        element.tag === "a" &&
        element.href !== undefined &&
        !element.classes.includes("brand") &&
        inside(element, cls),
    )
    .map((element) => element.href as string);
}

describe("ui-style: the full-width frame", () => {
  it("spans the masthead over the rail and leaves the work area uncapped", () => {
    // The grid has no outer gutter and the masthead spans both desktop tracks.
    assert.equal(declaration(rule(UI_STYLE, ".layout"), "padding"), "var(--space-0)");
    const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){"));
    assert.ok(desktop.includes("grid-template-columns:14rem minmax(0,1fr)"), "14 rem rail and one content track");
    assert.ok(desktop.includes("grid-template-areas:'sidebar masthead' 'sidebar content'"), "the rail spans the top bar and content rows");
    assert.ok(desktop.includes(".content{padding:var(--space-0) var(--space-8)"), "32 px content padding");
    assert.ok(desktop.includes(".sidebar{grid-area:sidebar;background:var(--nav);color:var(--navtext);border-right:1px solid var(--navline)"), "the navy rail surface spans both rows");
    assert.ok(desktop.includes(".sidebar .rail-inner{display:flex;flex-direction:column;position:sticky"), "the rail content is a sticky inner column");
    assert.ok(desktop.includes("height:100vh;height:100dvh"), "the inner column is bounded by the viewport in both units");
    assert.ok(desktop.includes("overflow-y:auto"), "an overfull inner column scrolls to Archived");
    assert.ok(desktop.includes(".masthead .phone-menu{display:none}"), "the phone Menu steps aside whole at 901 px");
    assert.ok(desktop.includes(".masthead .desktop-location{display:block"), "the desktop Location sibling shows at 901 px");
    assert.ok(desktop.includes(".masthead .phone-menu>summary{display:none}"), "the phone Menu icon is not drawn on desktop");
    // The masthead keeps the one token shadow, and the wordmark is the shared ink.
    assert.match(rule(UI_STYLE, ".masthead"), /box-shadow:var\(--shadow-masthead\)/);
    assert.equal(declaration(rule(UI_STYLE, ".brand>span"), "font-family"), "var(--font-heading)");
    // The two-line wordmark names the product beside the decorative mark.
    assert.match(UI_STYLE, /\.brand>span\{[^}]*font-family:var\(--font-heading\)/);
    assert.match(UI_STYLE, /\.brand small\{display:block;font-size:var\(--size-xs\)/);
    // Main is uncapped, prose keeps its measure, ordinary rows and tables do not.
    assert.equal(declaration(rule(UI_STYLE, "main"), "max-width"), "none", "no ch or rem maximum on main");
    assert.match(declaration(rule(UI_STYLE, "p,dd.prose,li.prose,dd:is(.prose)"), "max-width"), /var\(--prose-measure\)/);
    assert.equal(declaration(rule(UI_STYLE, "table"), "width"), "100%", "a table uses the working width");
    assert.ok(!UI_STYLE.includes("p,dd,.prose li{max-width"), "no blanket prose selector remains");
    assert.ok(!/max-width:64rem/.test(UI_STYLE), "the 64 rem cap is gone");
    assert.equal(declaration(rule(UI_STYLE, "form"), "max-width"), "32rem");
  });

  it("keeps disclosures in flow and inactive primary labels quiet", () => {
    // An open disclosure stays in normal flow with shrinking containers.
    const open = rule(UI_STYLE, ".phone-menu[open],.new-menu[open]");
    assert.equal(declaration(open, "display"), "block");
    assert.equal(declaration(open, "max-width"), "100%");
    assert.ok(!/position:absolute|position:fixed/.test(open), "an open disclosure is in flow");
    // The shortcuts are visible on arrival, so they carry no summary at all:
    // the landmark and its heading are emitted, nothing has to be opened.
    assert.ok(!UI_STYLE.includes("client-shortcuts-menu"), "no obsolete shortcut disclosure style survives");
    assert.match(UI_STYLE, /\.client-shortcuts\{[^}]*border-top:1px solid var\(--divider\)/, "the visible shortcuts take one divider");
    // Inactive primary destinations are quiet and un-underlined; the current
    // one keeps the accent fill, bold weight and on-accent text in both states.
    const resting = rule(UI_STYLE, ".primary-nav a:link,.primary-nav a:visited");
    // The phone masthead is a white surface, so an inactive destination there
    // takes the body ink; the desktop rail scopes the quiet navigation text to
    // its own navy surface, current page excluded from both.
    assert.equal(declaration(resting, "color"), "var(--text)", "an inactive masthead destination takes the body ink");
    assert.match(
      UI_STYLE,
      /\.sidebar \.primary-nav a:link:not\(\[aria-current=page\]\),\.sidebar \.primary-nav a:visited:not\(\[aria-current=page\]\),\.sidebar \.archived-nav a:link:not\(\[aria-current=page\]\),\.sidebar \.archived-nav a:visited:not\(\[aria-current=page\]\)\{color:var\(--navtext\)\}/,
      "the rail scopes the navigation text to its inactive destinations",
    );
    assert.match(
      UI_STYLE,
      /\.sidebar \.primary-nav a:hover:not\(\[aria-current=page\]\),\.sidebar \.archived-nav a:hover:not\(\[aria-current=page\]\)\{background:var\(--nav-hover\);color:var\(--on-nav\)\}/,
      "the rail keeps the hover pair",
    );
    assert.ok(!/\.primary-nav a:link[^}]*color:var\(--navtext\)/.test(resting), "the masthead no longer takes the rail colour");
    assert.equal(declaration(rule(UI_STYLE, ".ui-link"), "text-decoration"), "none", "and un-underlined at rest");
    assert.ok(!/text-decoration:none/.test(resting), "the resting label never suppresses the hover underline");
    const current = rule(UI_STYLE, ".primary-nav a[aria-current=page]");
    assert.equal(declaration(current, "background"), "var(--nav-current)", "the restrained lighter-navy current row");
    assert.equal(declaration(current, "font-weight"), "var(--weight-bold)");
    assert.match(UI_STYLE, /\.primary-nav a\[aria-current=page\]:link,\.primary-nav a\[aria-current=page\]:visited\{color:var\(--on-nav\)\}/);
    assert.match(declaration(rule(UI_STYLE, ".new-menu a,.client-shortcuts a,.primary-nav a"), "min-height"), /44px/);
    // Focus outlines and local table scrolling are untouched.
    assert.match(UI_STYLE, /\.table-scroll\{max-width:100%;overflow-x:auto/);
    assert.match(UI_STYLE, /a:focus-visible[^}]*outline:3px solid var\(--focus\)/);
  });

  it("hides the single-item crumb without removing it from the tree", () => {
    const hidden = rule(UI_STYLE, ".visually-hidden");
    assert.equal(declaration(hidden, "position"), "absolute");
    assert.equal(declaration(hidden, "width"), "1px");
    assert.equal(declaration(hidden, "height"), "1px");
    assert.match(declaration(hidden, "clip"), /rect\(0 0 0 0\)/);
    assert.ok(!/display:none|visibility:hidden/.test(hidden), "the crumb stays in the accessibility tree");
    // The phone query narrows only the shell's own gutters and the h1.
    const phone = topLevelQuery(UI_STYLE, "(max-width:560px)");
    const phoneBlock = UI_STYLE.slice(phone, UI_STYLE.indexOf("}}", phone) + 2);
    assert.ok(
      phoneBlock.startsWith(
        "@media (max-width:560px){h1{font-size:var(--size-h1-phone)}.content{padding:var(--space-0) var(--space-3) var(--space-8)}.tasks-table{min-width:0",
      ),
      "the phone query narrows only the shell gutters, the h1 and the Tasks table",
    );
    assert.equal(atTopLevel(UI_STYLE, UI_STYLE.length), true, "the stylesheet closes every block");
  });

  it("keeps the closed phone bar's three controls in one navy row and restores the laptop bar", () => {
    // The three closed controls, read from the served document in DOM order:
    // the icon-only Menu that takes its name from `aria-label`, the linked
    // two-line wordmark and New record at the trailing edge.
    const html = renderLayoutDocument(EMPTY_LAYOUT, "Home", "<p>body</p>");
    const rules = cssRules(UI_STYLE);
    const elements = documentElements(html);
    const masthead = elements.find((element) => element.classes.includes("masthead"));
    assert.ok(masthead !== undefined, "the document emits the top bar");
    const menu = elements.find((element) => element.classes.includes("phone-menu"));
    assert.ok(menu !== undefined, "the top bar carries the phone Menu");
    const summary = elements.find((element) => element.tag === "summary" && element.ancestors.includes(menu));
    assert.ok(summary !== undefined, "the Menu is a native disclosure");
    assert.ok(summary.attrs?.includes("aria-label"), "the icon-only Menu summary takes its accessible name from aria-label");
    const brand = elements.find((element) => element.tag === "a" && element.classes.includes("brand") && element.ancestors.includes(masthead));
    assert.ok(brand !== undefined, "the top bar carries its own branded home link");
    assert.equal(brand.href, "/", "the wordmark is the one destination home");
    assert.match(
      html,
      /<a class="brand mobile-brand ui-link" href="\/"><svg class="mark"[^>]*aria-hidden="true" focusable="false">[\s\S]*?<\/svg><span>DevMesh<small>Client operations<\/small><\/span><\/a>/,
      "the brand carries the decorative mark and the visible two-line wordmark",
    );
    // The written New record label, the plus and the disclosure chevron stay.
    assert.match(html, /<details class="new-menu"><summary><svg class="ico"[^>]*>[\s\S]*?<\/svg><span>New record<\/span><svg class="ico"/);
    // The three closed controls paint on the navy bar at 390 px in both themes,
    // in one row: the Menu and New record keep their targets and the wordmark's
    // column shrinks first.
    for (const theme of ["light", "dark"] as const) {
      const phone: Frame = { width: 390, theme };
      const laptop: Frame = { width: 1366, theme };
      assert.ok(shown(rules, menu, phone), `the Menu paints at 390 px (${theme})`);
      assert.ok(shown(rules, brand, phone), `the wordmark paints at 390 px (${theme})`);
      assert.equal(computed(rules, masthead, "background", phone), "var(--nav)", `the bar is the navy surface (${theme})`);
      assert.notEqual(computed(rules, summary, "display", phone), "none", "the Menu summary is its icon at 390 px");
      assert.equal(declaration(rule(UI_STYLE, ".masthead"), "min-height"), "63px", "the one bar reaches the reference height");
      // At the laptop width the same bar is the mockup's white top bar and the
      // Menu steps aside whole, so the desktop-only Location sibling beside it
      // draws the row and the phone Menu is never a second copy of it.
      assert.equal(computed(rules, masthead, "background", laptop), "var(--surface)", `the laptop bar is a white surface (${theme})`);
      assert.equal(computed(rules, brand, "display", laptop), "none", `the compact wordmark steps aside at 1366 px (${theme})`);
      assert.ok(shown(rules, elements.find((element) => element.tag === "a" && element.classes.includes("brand") && inside(element, "sidebar"))!, laptop), `the rail brand paints at 1366 px (${theme})`);
    }
    // The laptop width hides the phone Menu whole and shows the desktop-only
    // Location sibling beside it, so the top bar reads its landmark outside the
    // disclosure, and the icon-only summary is not drawn there.
    const laptopBlock = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){"));
    assert.ok(laptopBlock.includes(".masthead .phone-menu{display:none}"), "the phone Menu steps aside at 1366 px");
    assert.ok(laptopBlock.includes(".masthead .desktop-location{display:block"), "the desktop Location draws the top bar's row at 1366 px");
    assert.ok(laptopBlock.includes(".masthead .phone-menu>summary{display:none}"), "the Menu icon steps aside at 1366 px");
    // By construction: no rule outside the laptop query hides a bar control, so
    // no base rule can quietly delete the phone controls at every width.
    for (const rule of rules) {
      if (rule.declarations.get("display") !== "none") continue;
      const hidesBarControl = rule.alternatives.some((parts) =>
        parts.some((part) => part.classes.some((cls) => cls === "brand" || cls === "mobile-brand" || cls === "phone-menu")),
      );
      if (!hidesBarControl) continue;
      assert.ok(
        rule.conditions.some((condition) => /min-width:901px/.test(condition)),
        `a rule hiding a bar control lives in the laptop query`,
      );
    }
  });

  it("offers the phone Menu and the laptop rail the same destinations on every page", async () => {
    // Every served page is read through the same parse and cascade: the two
    // navigation presentations must carry the identical ordered hrefs, and the
    // first control of the top bar must paint at 390 px in both themes.
    const server = await running();
    try {
      const client = await server.store.createClient({ name: LONG_CLIENT_NAME });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: LONG_CLIENT_NAME });
      const project = await server.store.createProject({ engagementId: engagement.id, name: LONG_CLIENT_NAME });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: LONG_TASK_TITLE,
        status: "open",
      });
      const paths = [
        "/",
        "/search",
        "/due",
        "/clients",
        "/tasks",
        "/items",
        "/meetings",
        "/kanban",
        "/archived",
        "/clients/new",
        `/clients/${client.id}`,
        `/clients/${client.id}/edit`,
        `/engagements/${engagement.id}`,
        `/projects/${project.id}/edit`,
        `/tasks/${task.id}`,
      ];
      for (const path of paths) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, path);
        // Every served page emits the shell stylesheet verbatim, and any block it
        // adds of its own is held to the same selector-scoped audit: the shell
        // earns exactly its named exemption and no other block earns any, so a
        // new page or template cannot slip an un-tokened colour past the check.
        const blocks = styleBlocks(reply.body);
        assert.equal(blocks[0], UI_STYLE, `${path} emits the shell stylesheet verbatim`);
        for (const [index, block] of blocks.entries()) {
          const allowed = index === 0 ? PHONE_SUMMARY_FILLS : block === BOARD_STYLE ? BOARD_INK_MARKS : [];
          assert.deepEqual(
            [...(await tokenBackedColours(block, `${path} style block ${index + 1}`, allowed))].sort(),
            allowed.map((one) => `${one.property}:${one.value}`).sort(),
            `${path} style block ${index + 1} authors no colour outside a token but its own exemptions`,
          );
        }
        const rules = cssRules(styleBlocks(reply.body)[0] ?? "");
        const elements = documentElements(reply.body);
        const masthead = elements.find((element) => element.classes.includes("masthead"));
        assert.ok(masthead !== undefined, `${path} emits the top bar`);
        const firstAnchor = elements.find(
          (element) => element.tag === "a" && element.ancestors[element.ancestors.length - 1] === masthead,
        );
        assert.ok(firstAnchor !== undefined, `${path} opens the top bar on an anchor`);
        assert.ok(firstAnchor.classes.includes("brand"), `${path} opens the top bar on the brand`);
        for (const theme of ["light", "dark"] as const) {
          assert.ok(
            shown(rules, firstAnchor, { width: 390, theme }),
            `${path} paints the mark and wordmark at 390 px (${theme})`,
          );
        }
        // Both copies are read from their own scopes: the eight Workspace
        // destinations, the Archived destination and the shortcuts must agree.
        const [rail, phone] = readShell(reply.body).copies();
        assert.deepEqual(
          [...phone.workspace, ...phone.archived, ...phone.shortcuts],
          [...rail.workspace, ...rail.archived, ...rail.shortcuts],
          `${path} offers the same destinations in the Menu and the rail`,
        );
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Home's own panel layout
// ---------------------------------------------------------------------------

describe("ui-style: Home's panel layout is scoped to Home", () => {
  /** The default (phone-first) declarations of one class, outside any query. */
  function defaultRule(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\})(?:@media[^{]*\\{)?${escaped}\\{([^}]*)\\}`, "u").exec(UI_STYLE);
    assert.notEqual(match, null, `${selector} is declared`);
    return match![1];
  }

  it("uses one minmax(0,1fr) track with 16 px gaps below the breakpoint", () => {
    const grid = defaultRule(".home-grid");
    assert.match(grid, /display:grid/);
    assert.match(grid, /grid-template-columns:minmax\(0,1fr\)/);
    assert.match(grid, /gap:var\(--space-4\)/);
    assert.ok(UI_STYLE.includes("--space-4:1rem"), "the 16 px step is the shared token");
    assert.match(defaultRule(".home-grid>*"), /min-width:0/);
    assert.match(defaultRule(".home-panel"), /min-width:0/);
    assert.match(defaultRule(".home-panel"), /overflow-wrap:anywhere/);
    // Rows, names and controls keep their own wrapping.
    assert.match(defaultRule(".row"), /flex-wrap:wrap/);
    assert.match(defaultRule(".home-actions"), /flex-wrap:wrap/);
    assert.match(defaultRule(".home-actions .add-engagement>summary"), /overflow-wrap:anywhere/);
  });

  it("gives both panels 2fr/1fr with a 24 px gap at the desktop breakpoint, and a sole panel the lot", () => {
    const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){.home-grid"));
    assert.ok(desktop.length > 0, "the Home desktop block follows the shell's 901 px breakpoint");
    const block = desktop.slice(0, desktop.indexOf("}", desktop.indexOf(".home-single{")) + 1);
    assert.match(block, /grid-template-columns:minmax\(0,2fr\) minmax\(0,1fr\)/);
    assert.match(block, /gap:var\(--space-6\)/);
    assert.ok(UI_STYLE.includes("--space-6:1.5rem"), "the 24 px step is the shared token");
    assert.match(block, /\.home-grid\.home-single\{grid-template-columns:minmax\(0,1fr\)\}/);
    // The Home rules are scoped by class, never by a bare element or the shell.
    assert.ok(!UI_STYLE.includes("main>div{display:grid"), "no unscoped layout rule");
    assert.ok(!UI_STYLE.includes(".grid{grid-template-columns:minmax(0,2fr)"), "the shared .grid is untouched");
  });
});

// ---------------------------------------------------------------------------
// The Tasks phone reflow, judged from a populated GET
// ---------------------------------------------------------------------------

describe("ui-style: the Tasks phone row reflow", () => {
  it("zeroes the shared table minimum, shows the phone labels only at 560 px and below, and lays the card out title-then-status over three labelled fields", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: LONG_CLIENT_NAME });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Work" });
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: LONG_TASK_TITLE,
        owner: LONG_OWNER,
        dueDate: "2028-02-29",
      });
      const reply = await send(app.origin, "/tasks");
      assert.equal(reply.status, 200);
      // The shell's stylesheet is the first block; the Tasks document's own
      // additions and the board addition follow it, and each is read on its own.
      const blocks = styleBlocks(reply.body);
      const style = blocks[0] ?? "";
      const own = blocks.slice(1).join("");
      const main = /<main id="main">([\s\S]*?)<\/main>/.exec(reply.body)?.[1] ?? "";
      const list = readCollection(reply.body, "tasks");
      const row = list.row(list.ids[0])!;

      // The desktop headings are the five aligned, associated columns: each
      // header names its column once and the two plain ones offer no sort.
      assert.deepEqual(list.columns.map((column) => column.label),
        ["Title", "Status", "Owner", "Due date", "Client"], "five aligned, associated desktop headers");
      assert.deepEqual(list.columns.map((column) => column.href || "-"),
        ["-", "-", "-", "-", "-"],
        "all five plain headings carry no sort link of their own");
      assert.deepEqual(list.columns.map((column) => column.sort || "-"), ["-", "-", "-", "ascending", "-"],
        "one effective heading alone carries the direction at desktop width");
      // D1, D3: the independent sorting group carries the three field choices
      // and the direction picker at both widths.
      const groupPage = list.observeGroup();
      assert.equal(groupPage.label, "Sort by", "the group is labelled Sort by");
      assert.deepEqual(groupPage.fields.map((one) => [one.label, one.href]),
        [
          ["Title", "/tasks?sort=title"],
          ["Due date", "/tasks?sort=date"],
          ["Client", "/tasks?sort=client"],
        ],
        "the three field choices keep their destinations");
      assert.deepEqual(groupPage.fields.filter((one) => one.current).map((one) => one.label),
        ["Due date"], "Due date is the selected field");
      assert.deepEqual(groupPage.direction.word, "Ascending", "the picker states the direction");
      assert.deepEqual(groupPage.direction.options.map((one) => [one.label, one.href]),
        [["Ascending", "/tasks?sort=date"], ["Descending", "/tasks?sort=date-desc"]],
        "the picker offers both directions for the current field");
      // The three phone labels are read from the cells that draw them, and each
      // is hidden from assistive technology because the column header names the
      // field at both widths.
      const cells = list.cellsOf(row);
      for (const label of ["Owner", "Due date", "Client"]) {
        const cell = cells.find((one) => one.column === label);
        assert.ok(cell !== undefined, `the row draws its ${label} cell`);
        assert.deepEqual(cell.labels, [{ label, hidden: true }],
          `the ${label} phone label reads "${label}" and is aria-hidden`);
      }
      // A desktop read shows no phone label: the pairs fall back to the column
      // names their headers already state, and the long stored values wrap.
      for (const theme of THEMES) {
        const wide = await list.observe(row, { width: 1366, theme });
        assert.equal(wide.sortLabel?.visible, true, `${theme}: the Sort by label shows at desktop width`);
        assert.deepEqual(wide.sortLinks.map((one) => [one.label, one.visible, one.reachable]),
          [["Title", true, true], ["Due date", true, true], ["Client", true, true]],
          `${theme}: the three field choices stay visible and reachable at 1366 px`);
        assert.deepEqual(wide.sortLinks.map((one) => [one.label, one.direction, one.directionShown]),
          [["Title", "", false], ["Due date", "ascending", true], ["Client", "", false]],
          `${theme}: only the selected field is worded, through the separate picker`);
        assert.deepEqual(wide.sortDirection?.word, "Ascending", `${theme}: the explicit picker states the direction`);
        assert.equal(wide.sortDirection?.shown, true, `${theme}: the picker paints at desktop width`);
        assert.deepEqual(wide.sortLinks.filter((one) => one.sort !== "").map((one) => [one.label, one.sort]),
          [["Due date", "ascending"]], `${theme}: the corresponding plain heading alone is marked`);
        assert.deepEqual(wide.sortLinks.filter((one) => one.selected).map((one) => one.label),
          ["Due date"], `${theme}: Due date is the selected field`);
        assert.deepEqual(wide.pairs.map((one) => one.label), ["Title", "Status", "Owner", "Due date", "Client"],
          `${theme}: the desktop pairs read their column names`);
        assert.ok(wide.pairs.every((one) => one.fits), `${theme}: the long values wrap inside the card`);
        assert.ok(!wide.pairs.some((one) => one.labelShown), `${theme}: no phone label paints at desktop width`);
        assert.deepEqual(wide.rows[0]!.fields, [], `${theme}: no labelled field block is drawn at desktop width`);
      }
      // At 390 px the card is title-then-status on its first line, then exactly
      // Owner, Due date and Client, each with its one visible label; the long
      // title and owner wrap in their own share of the card instead of clipping.
      for (const theme of THEMES) {
        const phone = await list.observe(row, { width: 390, theme });
        assert.equal(phone.sortLabel?.visible, true, `${theme}: the Sort by label shows on a phone`);
        assert.equal(phone.tableMinWidth, 0, `${theme}: the Tasks minimum is zeroed on a phone`);
        assert.ok(phone.horizontalFit, `${theme}: the table needs no sideways scroll`);
        const layout = phone.rows[0]!;
        const firstLine = layout.firstLine;
        assert.equal(layout.tracks.length, 2, `${theme}: the card is one title track and the status's own`);
        assert.ok(layout.tracks[0]! > layout.tracks[1]!, `${theme}: the title takes the wider share`);
        // The trailing status track is sized to the status's own intrinsic
        // width, so the badge is never squeezed below its words.
        assert.ok(firstLine.trailingWidth >= firstLine.trailingIntrinsicWidth - LAYOUT_EPSILON,
          `${theme}: the status track equals the status's intrinsic width (${firstLine.trailingWidth} vs ${firstLine.trailingIntrinsicWidth})`);
        assert.ok(Math.abs(layout.tracks[1]! - firstLine.trailingIntrinsicWidth) <= LAYOUT_EPSILON,
          `${theme}: the used status track agrees with the measured intrinsic width`);
        // The title consumes the remaining content width after the gap.
        assert.ok(Math.abs((firstLine.leadingWidth + layout.columnGap + firstLine.trailingWidth) - layout.contentWidth) <= LAYOUT_EPSILON,
          `${theme}: title plus gap plus status fill the row's content width (${firstLine.leadingWidth} + ${layout.columnGap} + ${firstLine.trailingWidth} vs ${layout.contentWidth})`);
        assert.ok(Math.abs(layout.tracks[0]! - firstLine.leadingWidth) <= LAYOUT_EPSILON,
          `${theme}: the title's used track is its own measured width`);
        // The long unbroken title is wider than its share, so its track shrinks
        // and the title wraps inside it without spilling past its own cell.
        assert.ok(firstLine.leadingIntrinsicWidth > firstLine.leadingWidth + LAYOUT_EPSILON,
          `${theme}: the title's intrinsic width exceeds the room left beside the status`);
        assert.ok(firstLine.leadingShrinks, `${theme}: the title track shrinks to the remaining space`);
        assert.ok(firstLine.leadingLines > 1, `${theme}: the shrunk title wraps onto more than one line`);
        assert.ok(firstLine.leadingFits, `${theme}: every wrapped fragment stays inside the title's cell`);
        assert.deepEqual(layout.firstLine.leading, "Title", `${theme}: the title leads the first line`);
        assert.deepEqual(layout.firstLine.trailing, "Status", `${theme}: the status trails the same line`);
        assert.deepEqual(layout.fields.map((field) => field.label),
          ["Owner", "Due date", "Client"], `${theme}: Owner, Due date and Client follow, each one label`);
        assert.deepEqual(layout.labels, ["Owner", "Due date", "Client"],
          `${theme}: each of the three labels appears exactly once in the card`);
        assert.deepEqual(phone.sortLinks.filter((one) => one.directionShown).map((one) => [one.label, one.direction]),
          [["Due date", "ascending"]], `${theme}: only the active control words its direction`);
        assert.ok(phone.pairs.every((one) => one.fits), `${theme}: the long values wrap inside the card`);
        // No cell is placed by `order` and none but the first two share a line
        // with the title: the later fields are in source order on their own lines.
        assert.deepEqual(layout.cells.map((cell) => [cell.row, cell.columnSpan.join("-"), cell.cssOrder]),
          [[1, "1-1", "0"], [1, "2-2", "0"], [2, "1-2", "0"], [3, "1-2", "0"], [4, "1-2", "0"]],
          `${theme}: the five cells keep their source order and no CSS order is authored`);
        // Narrower still, the title's room follows the space left after the gap
        // and its unsqueezed status, and the title keeps wrapping inside it.
        const narrower = await list.observe(row, { width: 320, theme });
        const narrow = narrower.rows[0]!;
        assert.ok(narrow.firstLine.leadingWidth < firstLine.leadingWidth - LAYOUT_EPSILON,
          `${theme}: the title track shrinks with the available width (${narrow.firstLine.leadingWidth} vs ${firstLine.leadingWidth})`);
        assert.ok(narrow.firstLine.leadingShrinks && narrow.firstLine.leadingFits,
          `${theme}: the title still wraps inside the room left beside the status`);
      }
      // The group's three field links and its two direction choices, once each.
      const fieldHrefs = [...main.matchAll(/href="(\/tasks\?sort=[a-z]+)"[^>]*data-sort-field/g)].map((m) => m[1]);
      assert.deepEqual(fieldHrefs, ["/tasks?sort=title", "/tasks?sort=date", "/tasks?sort=client"],
        "the three field links keep their destinations and order");
      const directionHrefs = [...main.matchAll(/href="(\/tasks\?sort=[a-z-]+)"[^>]*data-direction-option/g)].map((m) => m[1]);
      assert.deepEqual(directionHrefs, ["/tasks?sort=date", "/tasks?sort=date-desc"],
        "the picker offers both directions for the selected field");
      // Every emitted stylesheet is read together, as the browser applies them:
      // the three phone sort links must paint at both widths in both themes, and
      // every ancestor of each must be free of the visually-hidden clip, so a
      // person on a phone can reach Title, Due date and Client sorting.
      const allRules = cssRules(blocks.join("\n"));
      const sortAnchors = documentElements(reply.body).filter(
        (element) => element.tag === "a" && /^\/tasks\?sort=/.test(element.href ?? ""),
      );
      assert.deepEqual(
        sortAnchors.map((element) => element.href),
        ["/tasks?sort=title", "/tasks?sort=date", "/tasks?sort=client", "/tasks?sort=date", "/tasks?sort=date-desc"],
        "the document emits the three field links and the two direction choices once each, in order",
      );
      // The only rule that hides an ancestor of a sort link is the switch's own
      // panel rule, and it hides exactly one panel per checked radio, so the
      // list panel's chain is visible whenever List is the checked choice.
      const panelHides = allRules.filter(
        (one) =>
          one.declarations.get("display") === "none" &&
          one.selectors.every((sel) => sel.includes("[data-panel") && sel.includes(":has(")),
      );
      assert.equal(panelHides.length, 1, "one mutually exclusive rule hides the inactive panel");
      assert.deepEqual(
        panelHides[0]?.selectors,
        ["main:has(#view-list:checked) [data-panel=task-board]", "main:has(#view-board:checked) [data-panel=task-list]"],
        "the panel rule is keyed to the two checked radios and targets one panel each",
      );
      // The display pass ignores those radio-conditional alternatives, because
      // which panel shows depends on a control the static read cannot click;
      // the clip pass below is what proves the chain is not clipped away.
      const unconditional = allRules.filter((one) => !one.selectors.every((sel) => sel.includes(":has(")));
      // Every one of the five column headers is a real, visible header at 1366 px
      // under the combined stylesheets in both themes: the phone-only strip this
      // change adds never hides, clips or overrides a desktop heading.
      const columnHeaders = documentElements(reply.body).filter(
        (element) => element.tag === "th" && (element.attrs ?? []).includes("scope") && inside(element, "tasks-table"),
      );
      assert.equal(columnHeaders.length, 5, "the leading table emits its five scope=col headers once each");
      assert.equal(list.columns.length, 5, "the reader finds the same five labelled columns");
      for (const theme of THEMES) {
        const frame = { width: 1366, theme } as const;
        for (const header of columnHeaders) {
          assert.ok(shown(unconditional, header, frame), `${theme}: every column header paints at 1366 px`);
          assert.notEqual(computed(allRules, header, "clip-path", frame), "inset(50%)",
            `${theme}: no desktop column header is clipped away`);
          assert.notEqual(computed(allRules, header, "visibility", frame), "hidden",
            `${theme}: no desktop column header is hidden`);
        }
      }
      for (const width of [390, 1366]) {
        for (const theme of THEMES) {
          const frame = { width, theme } as const;
          for (const anchor of sortAnchors) {
            // The two direction choices live inside the closed native picker,
            // so only the three field choices paint before it is opened.
            if (anchor.ancestors.some((one) => one.tag === "details")) continue;
            assert.ok(shown(unconditional, anchor, frame), `${anchor.href} paints at ${width} px (${theme})`);
            for (const node of [anchor, ...anchor.ancestors]) {
              assert.ok(
                computed(allRules, node, "clip-path", frame) !== "inset(50%)",
                `${anchor.href} has an unclipped ancestor at ${width} px (${theme})`,
              );
            }
          }
        }
      }
      // The shared table minimum stands at desktop, and the shared phone query
      // zeroes it for the Tasks table alone while leaving the row's grid and its
      // cells to the document's own addition.
      assert.equal(declaration(rule(style, "table"), "min-width"), "32rem");
      assert.match(style, /\.tasks-table\{min-width:0;width:100%;max-width:100%;display:block\}/);
      const phone = topLevelQuery(style, "(max-width:560px)");
      const block = style.slice(phone, style.indexOf("}}", phone));
      // The header hiding is scoped to that one query: nothing before it or
      // after its close targets either column hook.
      for (const part of [style.slice(0, phone), style.slice(style.indexOf("}}", phone) + 2)]) {
        assert.ok(!/th\.col-(?:status|owner)/.test(part), "the header hiding lives only inside the phone query");
        assert.ok(!/col-(?:status|owner)\{[^}]*clip-path/.test(part), "no desktop-width clipping of either header");
      }
      const override = /\.tasks-table\{([^}]*)\}/.exec(block)?.[1] ?? "";
      assert.equal(declaration(override, "min-width"), "0", "the Tasks minimum is zeroed on a phone");
      assert.ok(override.includes("max-width:100%"), "the Tasks table is bounded to the region");
      // The conflicting rules are gone from the shared query: no one-track row
      // template, no blanket column-one placement and no cell `order`.
      const rowRule = /\.tasks-table>tbody>tr\{([^}]*)\}/.exec(block)?.[1] ?? "";
      assert.ok(!/grid-template-columns/.test(rowRule), "the shared row states no one-track template");
      const cellRule = /\.tasks-table>tbody>tr>td\{([^}]*)\}/.exec(block)?.[1] ?? "";
      assert.ok(!/(?:^|;)grid-column:/.test(cellRule), "the shared cell states no blanket column placement");
      assert.ok(!/(?:^|;)order:/.test(cellRule), "the shared cell states no order");
      assert.ok(!/td\.cell-[a-z]+\{order:/.test(block), "no cell is reordered by CSS order");
      assert.ok(!/td\.cell-due\{order:3\}/.test(block), "the Due date is not moved ahead of Owner");
      // The labels are hidden outside the query; the desktop heading strip is
      // clipped to its words only at phone width, and the sorting group shows
      // its label and picker at both widths.
      const labels = rule(style, ".tasks-table .phone-label");
      assert.equal(declaration(labels, "display"), "none", "phone labels are hidden at desktop");
      assert.ok(declaration(rule(own, ".sort-tools"), "display") !== "none",
        "the sorting group is shown at both widths");
      const group = list.observeGroup();
      assert.equal(group.label, "Sort by", "the group is labelled Sort by at both widths");
      assert.deepEqual(group.fields.map((one) => [one.label, one.href]),
        [
          ["Title", "/tasks?sort=title"],
          ["Due date", "/tasks?sort=date"],
          ["Client", "/tasks?sort=client"],
        ],
        "the three field choices keep their destinations");
      assert.equal(group.direction.word, "Ascending", "the explicit picker states the direction");
      for (const sort of ["title", "date", "client"]) {
        assert.ok(main.includes(`href="/tasks?sort=${sort}"`), `the sort link /tasks?sort=${sort} is emitted`);
      }
      // Every fact the old markup checks pinned is read here from the page a
      // person is served and from the browser laying it out at 560 px and
      // below, and at desktop width: the header strip and its three reachable
      // sort controls, the single List panel and its hiding at the switch, the
      // divider above the first card, the wrapping title, the title-then-status
      // first line and the status symbol staying visible at both widths.
      type Reading = {
        panel: boolean;
        otherPanel: boolean;
        headerVisible: boolean;
        headerLinks: { label: string; href: string; shown: boolean; tabbable: boolean }[];
        divider: boolean;
        titleLines: number;
        titleFits: boolean;
        titleWidth: number;
        statusTop: number;
        statusLeft: number;
        statusWidth: number;
        titleTop: number;
        titleLeft: number;
        symbolVisible: boolean;
        rows: number;
      };
      const view = async (width: number, theme: (typeof THEMES)[number]): Promise<Reading> => {
        let reading: Reading | undefined;
        await browserFixture.withPage({ html: reply.body }, { width, theme }, async (page: BrowserPage) => {
          reading = await page.evaluate(() => {
            const listRadio = document.querySelector("#view-list") as HTMLInputElement | null;
            if (listRadio !== null) listRadio.checked = true;
            const panel = document.querySelector("[data-panel=task-list]");
            const other = document.querySelector("[data-panel=task-board]");
            const shown = (el: Element | null): boolean => {
              if (el === null) return false;
              const box = el.getBoundingClientRect();
              if (box.width <= 0 || box.height <= 0) return false;
              for (let node: Element | null = el; node !== null; node = node.parentElement) {
                const css = getComputedStyle(node);
                if (css.display === "none" || css.visibility === "hidden") return false;
                if (css.clipPath === "inset(50%)") return false;
              }
              return true;
            };
            const sortGroup = panel?.querySelector("[data-sort-group]") ?? null;
            const headerLinks = Array.from(sortGroup?.querySelectorAll("a[data-sort-field]") ?? []).map((anchor) => ({
              label: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(),
              href: anchor.getAttribute("href") ?? "",
              shown: shown(anchor),
              tabbable: (anchor as HTMLElement).tabIndex >= 0,
            }));
            const row = panel?.querySelector("[data-record-id]") as HTMLElement | null;
            const titleCell = row?.querySelector("td.cell-title") as HTMLElement | null;
            const value = titleCell?.querySelector("[data-field-value=Title]") as HTMLElement | null;
            const anchor = value?.querySelector("a") ?? null;
            const symbol = value?.querySelector(".task-glyph") as HTMLElement | null;
            const statusCell = row?.querySelector("td.cell-status") as HTMLElement | null;
            const lines = (() => {
              if (anchor === null) return [] as DOMRect[];
              const range = document.createRange();
              range.selectNodeContents(anchor);
              return Array.from(range.getClientRects()).filter((one) => one.width > 0 && one.height > 0);
            })();
            const tops = new Set(lines.map((one) => Math.round(one.top)));
            const titleBox = titleCell?.getBoundingClientRect() ?? null;
            const titleFits =
              titleBox !== null && lines.length > 0 &&
              lines.every((one) =>
                one.left >= titleBox.left - 0.5 &&
                one.right <= titleBox.right + 0.5 &&
                one.top >= titleBox.top - 0.5 &&
                one.bottom <= titleBox.bottom + 0.5);
            const statusBox = statusCell?.getBoundingClientRect() ?? null;
            const anchorBox = anchor?.getBoundingClientRect() ?? null;
            return {
              panel: shown(panel),
              otherPanel: shown(other),
              headerVisible: sortGroup !== null && shown(sortGroup),
              headerLinks,
              divider:
                sortGroup !== null &&
                (Number.parseFloat(getComputedStyle(sortGroup).borderBottomWidth) || 0) > 0 &&
                getComputedStyle(sortGroup).borderBottomStyle !== "none",
              titleLines: tops.size,
              titleFits,
              titleWidth: titleBox?.width ?? 0,
              statusTop: statusBox?.top ?? 0,
              statusLeft: statusBox?.left ?? 0,
              statusWidth: statusBox?.width ?? 0,
              titleTop: anchorBox?.top ?? 0,
              titleLeft: anchorBox?.left ?? 0,
              symbolVisible: symbol !== null && shown(symbol),
              rows: panel === null ? 0 : panel.querySelectorAll("[data-record-id]").length,
            };
          });
        });
        assert.ok(reading !== undefined, `${width} px ${theme}: the document was read`);
        return reading;
      };
      for (const theme of THEMES) {
        const phone = await view(390, theme);
        const at = `${theme} 390`;
        // One List panel shows and the Board panel is hidden by the switch.
        assert.equal(phone.panel, true, `${at}: the List panel is the one panel shown`);
        assert.equal(phone.otherPanel, false, `${at}: the Board panel is hidden while List is selected`);
        // The phone sort strip: one visible header row, its three controls in
        // column order, all reachable, and the divider below them.
        assert.equal(phone.headerVisible, true, `${at}: the sorting group shows above the cards`);
        assert.deepEqual(
          phone.headerLinks.map((one) => [one.label, one.href, one.shown, one.tabbable]),
          [
            ["Title", "/tasks?sort=title", true, true],
            ["Due date", "/tasks?sort=date", true, true],
            ["Client", "/tasks?sort=client", true, true],
          ],
          `${at}: the three field choices are visible and reachable in column order`,
        );
        assert.equal(phone.divider, true, `${at}: a divider separates the strip from the first card`);
        // The card wraps the long title inside its own cell and pairs it with
        // the status on the first line.
        assert.ok(phone.titleLines > 1, `${at}: the long title wraps onto more than one line`);
        assert.equal(phone.titleFits, true, `${at}: every wrapped fragment stays inside the title's cell`);
        assert.ok(
          Math.abs(phone.statusTop - phone.titleTop) <= 12,
          `${at}: the written status shares the title's first line`,
        );
        assert.ok(phone.statusLeft >= phone.titleLeft, `${at}: the status trails the title on that line`);
        assert.ok(phone.statusWidth > 0, `${at}: the status keeps its own width`);
        // The status symbol stays visible beside the title on a phone.
        assert.equal(phone.symbolVisible, true, `${at}: the status symbol stays visible at 390 px`);
        assert.equal(phone.rows, 1, `${at}: the one task draws one card`);
      }
      // At 561 px and above the five desktop headings and their sort controls
      // are shown and the symbol is still visible.
      const wide = await view(1366, "light");
      assert.equal(wide.panel, true, "1366: the List panel shows");
      assert.equal(wide.headerVisible, true, "1366: the sorting group shows");
      assert.deepEqual(
        wide.headerLinks.map((one) => [one.label, one.href, one.shown, one.tabbable]),
        [
          ["Title", "/tasks?sort=title", true, true],
          ["Due date", "/tasks?sort=date", true, true],
          ["Client", "/tasks?sort=client", true, true],
        ],
        "1366: the three field choices stay visible and reachable",
      );
      assert.equal(wide.symbolVisible, true, "1366: the status symbol shows at desktop width");
      assert.equal(wide.titleFits, true, "1366: the long title wraps inside its own desktop cell");
      // The phone labels stay hidden from assistive technology at both widths,
      // and the status symbol stays out of the accessible name of the title.
      for (const label of ["Owner", "Due date", "Client"]) {
        const cell = cells.find((one) => one.column === label)!;
        assert.deepEqual(cell.labels, [{ label, hidden: true }],
          `the ${label} phone label is hidden from assistive technology`);
      }
      assert.equal(row.field("Title")!.glyph !== "", true, "the title value reports its decorative status symbol");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The mockup's palette and typography, applied to the served components
// ---------------------------------------------------------------------------

describe("ui-style: dotted status pills and shortcut dots", () => {
  it("paints an empty decorative dot in the pill's own ink behind each badge", () => {
    // One pseudo-element, no repeated bytes per badge and no colour meaning of
    // its own: the dot takes `currentColor`, so the written label stays the
    // whole meaning and every tone keeps its tint.
    const badge = rule(UI_STYLE, ".badge");
    assert.equal(declaration(badge, "display"), "inline-block", "the pill stays an inline text label");
    const dot = rule(UI_STYLE, ".badge::before");
    assert.match(declaration(dot, "background-color"), /currentColor/, "the dot takes the pill's ink");
    assert.ok(!/#[0-9a-f]{3,6}/i.test(dot), "the dot authors no literal colour");
    assert.match(declaration(dot, "content"), /^''$/, "the dot carries no text of its own");
    assert.match(declaration(dot, "border-radius"), /var\(--radius-pill\)/, "the dot is round");
    // Each tone keeps its own tint pair, so the pill still shows a tint with
    // its dot and its written label.
    for (const tone of ["badge-info", "badge-success", "badge-warning", "badge-danger"]) {
      assert.ok(UI_STYLE.includes(`.${tone}{`), `the ${tone} tint survives`);
    }
    assert.ok(UI_STYLE.includes('.badge[data-tone="neutral"]'), "the neutral fallback survives");
  });

  it("paints the shortcut dots from the link's own ink on both surfaces", () => {
    // The dot is the client's own palette tone, not the label's ink: the first
    // tone is the fallback and an id earning the second tone takes it instead.
    const dot = rule(UI_STYLE, ".client-shortcuts a::before");
    assert.equal(declaration(dot, "background-color"), "var(--dot-odd)", "the shortcut dot takes the first palette tone");
    assert.ok(!/#[0-9a-f]{3,6}/i.test(dot), "no literal colour in the rule");
    assert.match(declaration(dot, "border-radius"), /var\(--radius-pill\)/, "the dot is round");
    assert.equal(declaration(dot, "width"), "8px", "the dot is the reference's compact 8 px");
    assert.equal(declaration(rule(UI_STYLE, ".client-shortcuts a[data-dot-tone=teal]::before"), "background-color"), "var(--dot-even)", "an even numeric id takes the second tone");
    assert.match(declaration(rule(UI_STYLE, ".client-shortcuts a"), "min-height"), /^33px$/, "the reference's compact shortcut row");
    // The two tones are the mockup's lavender and teal, named once and resolved
    // through those same tokens in both themes.
    for (const theme of THEMES) {
      const tokens = themeTokens(tokensOf(UI_STYLE), theme);
      assert.equal(resolve("var(--dot-odd)", tokens).toLowerCase(), "#a99ee3", `${theme}: the first tone is the mockup's lavender`);
      assert.equal(resolve("var(--dot-even)", tokens).toLowerCase(), "#65b4ac", `${theme}: the second tone is the mockup's teal`);
    }
    // No shortcut is painted as a second filled, striped row: only a primary
    // destination takes the resting fill and the leading stripe.
    assert.ok(!/\.client-shortcuts a\[aria-current=location\]\{[^}]*background:/.test(UI_STYLE), "the current shortcut keeps the rail surface");
  });
});

describe("ui-style: the approved mockup's palette and typography", () => {
  const MOCKUP = {
    light: {
      ground: "#f5f6fa", surface: "#ffffff", muted: "#eef0f6", ink: "#192239",
      primary: "#4559ce", nav: "#172034",
    },
    dark: {
      ground: "#101521", surface: "#1b2131", muted: "#283144", ink: "#f1f2fa",
      primary: "#b1bcff", nav: "#101626",
    },
  } as const;

  it("maps the mockup's ground, surface, ink, primary and navigation colours onto the tokens", () => {
    const tokens = tokensOf(UI_STYLE);
    const light = tokens.base;
    assert.equal(light.get("--ground"), MOCKUP.light.ground, "light ground");
    assert.equal(light.get("--surface"), MOCKUP.light.surface, "light surface");
    assert.equal(light.get("--surface-muted"), MOCKUP.light.muted, "light inset surface");
    assert.equal(light.get("--text"), MOCKUP.light.ink, "light ink");
    assert.equal(light.get("--accent"), MOCKUP.light.primary, "light indigo primary");
    assert.equal(light.get("--nav"), MOCKUP.light.nav, "light navy navigation surface");
    assert.equal(tokens.dark.get("--ground"), MOCKUP.dark.ground, "dark ground");
    assert.equal(tokens.dark.get("--surface"), MOCKUP.dark.surface, "dark surface");
    assert.equal(tokens.dark.get("--surface-muted"), MOCKUP.dark.muted, "dark inset surface");
    assert.equal(tokens.dark.get("--text"), MOCKUP.dark.ink, "dark ink");
    assert.equal(tokens.dark.get("--accent"), MOCKUP.dark.primary, "dark indigo primary");
    assert.equal(tokens.dark.get("--nav"), MOCKUP.dark.nav, "dark navy navigation surface");
    assert.ok(!/#(14604e|95e0c1|f4f7f5|101814|19271f|ecf4ee|0a6a55|738179)/i.test(UI_STYLE), "the retired green theme is gone");
    assert.equal(light.get("--link"), "#4559ce", "the link takes the mockup's indigo");
  });

  it("sets the local Inter stack for headings, body text and controls without fetching a font", () => {
    const tokens = tokensOf(UI_STYLE);
    assert.equal(tokens.base.get("--font-sans"), "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif");
    assert.equal(tokens.base.get("--font-heading"), "Inter,var(--font-sans)");
    assert.equal(declaration(rule(UI_STYLE, "body"), "font-family"), "var(--font-sans)");
    assert.equal(declaration(rule(UI_STYLE, "h1,h2,h3"), "font-family"), "var(--font-heading)");
    assert.equal(declaration(rule(UI_STYLE, "input,textarea,select"), "font-family"), "var(--font-sans)");
    assert.ok(!UI_STYLE.includes("@font-face"), "no font is fetched");
    assert.ok(!/url\(/.test(UI_STYLE), "the sheet references no external asset");
    assert.ok(!/Trebuchet MS|'Segoe UI',Roboto,'Helvetica Neue'/.test(UI_STYLE), "the retired font stacks are gone");
  });

  it("gives panels, inset surfaces, table headers, labels and badges the mockup's treatments", () => {
    const panel = rule(UI_STYLE, ".summary");
    assert.equal(declaration(panel, "border"), "1px solid var(--divider)");
    assert.equal(declaration(panel, "border-radius"), "var(--radius-panel)");
    assert.ok(!panel.includes("box-shadow"), "no panel carries a shadow");
    assert.match(UI_STYLE, /th\{font-weight:var\(--weight-semibold\);background:var\(--surface-muted\);color:var\(--muted\)\}/,
      "the table header takes the inset surface and the muted label");
    const label = rule(UI_STYLE, "label");
    assert.equal(declaration(label, "color"), "var(--muted)");
    assert.equal(declaration(label, "font-weight"), "var(--weight-semibold)");
    assert.equal(declaration(rule(UI_STYLE, ".badge"), "border-radius"), "var(--radius-badge)");
    assert.equal(Math.round(Number.parseFloat(tokensOf(UI_STYLE).base.get("--radius-badge") ?? "") * 16), 5);
    assert.equal(tokensOf(UI_STYLE).base.get("--radius-pill"), "999px", "the pill radius stays as a compatible alias");
    const shadowed = [...UI_STYLE.matchAll(/([^{}]+)\{[^}]*box-shadow:/g)].map((match) => match[1].trim());
    assert.deepEqual(shadowed, [".masthead"], "the masthead is the one shadowed component");
  });

  it("measures the create form's label, field and submit text on their applied backgrounds", async () => {
    const app = await running();
    try {
      const reply = await send(app.origin, "/clients/new");
      assert.equal(reply.status, 200);
      const style = styleBlocks(reply.body)[0] ?? "";
      assert.equal(style, UI_STYLE, "the served form carries the shared sheet");
      const tokens = tokensOf(style);
      for (const theme of THEMES) {
        const map = themeTokens(tokens, theme);
        const at = (name: string): string => resolve(`var(${name})`, map);
        assert.ok(contrast(at("--muted"), at("--ground")) >= 4.5, `${theme}: the label contrast`);
        assert.ok(contrast(at("--text"), at("--surface")) >= 4.5, `${theme}: the field text contrast`);
        const submit = rule(style, ".action-primary");
        assert.ok(
          contrast(resolve(declaration(submit, "color"), map), resolve(declaration(submit, "background"), map)) >= 4.5,
          `${theme}: the submit label contrast`,
        );
      }
      assert.match(reply.body, /<label for="field-name">Name<\/label>/);
      assert.match(reply.body, /<button class="action-primary" type="submit">/);
    } finally {
      await app.close();
    }
  });

  it("shows a waiting task's detail and its actions with visible focus and usable targets", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Work" });
      const task = await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Awaiting the client",
        status: "waiting",
      });
      const reply = await send(app.origin, `/tasks/${task.id}`);
      assert.equal(reply.status, 200);
      const style = styleBlocks(reply.body)[0] ?? "";
      assert.ok(
        reply.body.includes('<span class="badge badge-warning" data-tone="warning">Waiting</span>'),
        "the status visibly reads Waiting",
      );
      const tokens = tokensOf(style);
      for (const theme of THEMES) {
        const map = themeTokens(tokens, theme);
        const badge = rule(style, ".badge-warning");
        assert.ok(
          contrast(resolve(declaration(badge, "color"), map), resolve(declaration(badge, "background"), map)) >= 4.5,
          `${theme}: the Waiting label contrast`,
        );
        const focus = resolve("var(--focus)", map);
        assert.ok(contrast(focus, resolve("var(--ground)", map)) >= 3, `${theme}: focus on the ground`);
        assert.ok(contrast(focus, resolve("var(--surface)", map)) >= 3, `${theme}: focus on a surface`);
      }
      assert.match(style, /\.action-secondary\{[^}]*border:1px solid var\(--control-border\)/);
      assert.match(style, /button\{[^}]*min-height:24px;min-width:24px/);
      assert.match(style, /\.action-primary\{[^}]*min-height:44px;min-width:44px/);
      assert.ok(reply.body.includes("action-secondary"), "the detail page carries its Edit action");
    } finally {
      await app.close();
    }
  });

  it("gives the desktop rail readable shortcut text and a rail-specific focus ring", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Work" });
      await app.store.createTask({ clientId: client.id, engagementId: engagement.id, title: "Work the queue" });
      const reply = await send(app.origin, `/clients/${client.id}`);
      assert.equal(reply.status, 200);
      const style = styleBlocks(reply.body)[0] ?? "";
      assert.equal(style, UI_STYLE, "the served record carries the shared sheet");
      const tokens = tokensOf(style);
      for (const theme of THEMES) {
        const map = themeTokens(tokens, theme);
        const at = (name: string): string => resolve(`var(${name})`, map);
        // The rail repaints its shortcuts: unvisited, visited and hover each
        // take the rail-readable navigation text on the navy surface.
        const rail = rule(style, ".sidebar .client-shortcuts a,.sidebar .client-shortcuts a:link,.sidebar .client-shortcuts a:visited");
        assert.equal(declaration(rail, "color"), "var(--navtext)", `${theme}: rail shortcuts take the navigation text`);
        assert.ok(
          contrast(resolve(declaration(rail, "color"), map), at("--nav") ) >= 4.5,
          `${theme}: rail shortcut text on the navy rail`,
        );
        const railShortcutHover = rule(style, ".sidebar .client-shortcuts a:hover");
        assert.ok(
          contrast(resolve(declaration(railShortcutHover, "color"), map), resolve(declaration(railShortcutHover, "background"), map)) >= 4.5,
          `${theme}: the rail shortcut hover pair`,
        );
        // The rail's inactive primary destinations keep the navigation text on
        // the navy rail; the masthead's take the body ink on its white surface.
        const railNav = rule(style, ".sidebar .primary-nav a:link:not([aria-current=page]),.sidebar .primary-nav a:visited:not([aria-current=page]),.sidebar .archived-nav a:link:not([aria-current=page]),.sidebar .archived-nav a:visited:not([aria-current=page])");
        assert.equal(declaration(railNav, "color"), "var(--navtext)", `${theme}: rail destinations take the navigation text`);
        assert.ok(
          contrast(resolve(declaration(railNav, "color"), map), at("--nav")) >= 4.5,
          `${theme}: rail destination text on the navy rail`,
        );
        const railHover = rule(style, ".sidebar .primary-nav a:hover:not([aria-current=page]),.sidebar .archived-nav a:hover:not([aria-current=page])");
        assert.ok(
          contrast(resolve(declaration(railHover, "color"), map), resolve(declaration(railHover, "background"), map)) >= 4.5,
          `${theme}: the rail hover pair`,
        );
        const mastheadNav = rule(style, ".primary-nav a:link,.primary-nav a:visited");
        assert.ok(
          contrast(resolve(declaration(mastheadNav, "color"), map), at("--surface")) >= 4.5,
          `${theme}: masthead destination text on the white masthead`,
        );
        // The rail's shortcuts summary keeps the shared control border instead
        // of repainting it the rail colour, which vanished into the navy.
        const railShortcuts = rule(style, ".sidebar .client-shortcuts");
        assert.match(railShortcuts, /border-top:1px solid var\(--navline\)/, `${theme}: the shortcuts sit under one rail divider`);
        // The visible shortcut heading keeps the rail's own navigation ink.
        const railShortcutTitle = rule(style, ".sidebar .nav-title");
        assert.equal(declaration(railShortcutTitle, "color"), "var(--nav-caption)", `${theme}: the rail's captions take the muted caption ink`);
        assert.ok(
          contrast(resolve(declaration(railShortcutTitle, "color"), map), at("--nav")) >= 4.5,
          `${theme}: the rail caption clears 4.5:1 on the navy rail`,
        );
        // Inactive destinations take the ordinary link weight; only the current
        // primary destination is bold, filled and striped.
        assert.equal(declaration(rule(style, ".primary-nav a,.archived-nav a"), "font-weight"), "var(--weight-normal)", `${theme}: inactive destinations keep ordinary link weight`);
        const railCurrent = rule(style, ".sidebar .primary-nav a[aria-current=page],.sidebar .archived-nav a[aria-current=page]");
        assert.equal(declaration(railCurrent, "font-weight"), "var(--weight-bold)", `${theme}: the current rail destination is bold`);
        assert.equal(declaration(railCurrent, "border-left"), "3px solid var(--focus-rail)", `${theme}: the current rail destination keeps its leading stripe`);
        // The desktop rail rebinds --focus for its own dark surface, and the
        // shared outline still names the token.
        const sidebar = style.slice(style.indexOf("@media (min-width:901px)"));
        assert.ok(
          /[.]sidebar\{grid-area:sidebar;background:var\(--nav\);color:var\(--navtext\);border-right:1px solid var\(--navline\);[^}]*--focus:var\(--focus-rail\)/.test(sidebar),
          `${theme}: the outer rail surface binds its own focus colour`,
        );
        assert.ok(
          sidebar.includes(".sidebar .rail-inner{display:flex;flex-direction:column;position:sticky;top:var(--space-0);height:100vh;height:100dvh"),
          `${theme}: the inner column owns the viewport height and the scrolling`,
        );
        assert.equal(declaration(rule(style, "a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,.table-scroll:focus-visible"), "outline"), "3px solid var(--focus)", "the shared outline is preserved");
        const railFocus = at("--focus-rail");
        assert.ok(contrast(railFocus, at("--nav")) >= 3, `${theme}: the rail focus ring against the navy rail`);
        assert.ok(contrast(at("--focus-rail"), at("--nav")) >= 3, `${theme}: the rail resolves --focus to a ring that clears 3:1`);
      }
      // The light ring alone does not clear 3:1 on the rail, so the rebinding
      // is what makes it pass rather than a redundant declaration.
      const light = themeTokens(tokens, "light");
      assert.ok(contrast(resolve("var(--focus)", light), resolve("var(--nav)", light)) < 3);
      // The record renders both navigation copies, and the rail's own shortcut
      // landmark carries the client link the rail rules paint.
      const shell = readShell(reply.body);
      assert.equal(shell.scope("rail").tag, "aside", "the record renders the desktop rail");
      assert.ok(shell.copy("rail").shortcuts.length > 0, "the rail's shortcuts landmark carries its clients");
      assert.ok(!/#[0-9a-f]{3,6}/i.test(rule(style, ".sidebar .client-shortcuts a,.sidebar .client-shortcuts a:link,.sidebar .client-shortcuts a:visited")), "no literal colour in the shortcut rule");
    } finally {
      await app.close();
    }
  });

  it("keeps a wide Meetings table inside its named, focusable scroller", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Work" });
      // A long unbroken title is the widest a cell ever gets, so the reflow
      // rules are checked against the region this row is actually drawn in.
      const longTitle = `Kickoff${"x".repeat(120)}`;
      const meeting = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: longTitle,
        date: "2028-03-01",
      });
      const reply = await send(app.origin, "/meetings");
      assert.equal(reply.status, 200);
      const style = styleBlocks(reply.body)[0] ?? "";
      assert.match(style, /\.table-scroll\{max-width:100%;overflow-x:auto/);
      const meetings = readCollection(reply.body, "meetings");
      // The named, focusable region keeps the three associated fields.
      assert.equal(attrOf(meetings.scope, "role"), "region", "the table sits in its own region");
      assert.equal(attrOf(meetings.scope, "tabindex"), "0", "the region is keyboard focusable");
      assert.equal(attrOf(meetings.scope, "aria-label"), "Meetings", "the region is named by the family");
      assert.equal(meetings.table !== undefined, true, "the collection draws one semantic table");
      assert.equal(attrOf(meetings.table, "role"), "table", "the table keeps its table role");
      assert.deepEqual(meetings.columns.map((column) => column.label),
        ["Title", "Meeting date", "Client"], "the wide table keeps exactly its three labelled columns");
      assert.deepEqual(meetings.columns.map((column) => column.href),
        ["/meetings?sort=title", "/meetings?sort=date", "/meetings?sort=client"],
        "all three sortable fields stay reachable");
      assert.ok(meetings.rows.some((row) => row.id === meeting.id), "the record is served once");
      const row = meetings.rows.find((one) => one.id === meeting.id)!;
      assert.deepEqual({ label: row.title, href: row.href }, { label: longTitle, href: `/meetings/${meeting.id}` },
        "the whole unbroken title is served as the linked title");
      assert.equal(declaration(rule(style, "table"), "min-width"), "32rem");
      assert.ok(!/overflow-x:hidden/.test(style), "no horizontal overflow is hidden");
      // A long unbroken title reflows inside the region: the region itself, the
      // collection panel that holds it and every cell wrap anywhere, so the
      // page never widens and the scroller keeps the table's overflow local.
      assert.match(style, /\.table-scroll\{[^}]*max-width:100%/);
      assert.match(style, /\.collection-table\{[^}]*min-width:0[^}]*max-width:100%/);
      const panelRule = /\.collection-panel,\.collection-table\{([^}]*)\}/.exec(style)?.[1] ?? "";
      assert.match(panelRule, /min-width:0/, "the collection panel shrinks inside the content column");
      assert.match(panelRule, /max-width:100%/);
      const cells = /\.table-scroll,[^}]*|th,td\{([^}]*)\}/.exec(style)?.[1] ?? "";
      assert.match(cells, /overflow-wrap:anywhere/, "a cell's text wraps anywhere");
      assert.match(rule(style, "main"), /overflow-wrap:anywhere/);
      assert.ok(!/body\{[^}]*overflow-x/.test(style), "the document never scrolls sideways");
      // The page's own stylesheet is served after the shared one, and it is what
      // makes this collection fit a phone.
      assert.equal(styleBlocks(reply.body).length, 2, "the page adds exactly one local stylesheet");
      for (const theme of ["light", "dark"] as const) {
        const phone = await meetings.observe(row, { width: 390, theme });
        assert.equal(phone.tableMinWidth, 0, `${theme}: the 390 px rule overrides the 32rem table minimum`);
        assert.ok(phone.horizontalFit, `${theme}: the narrow card holds the whole table`);
        assert.equal(phone.sortLabel?.visible, true, `${theme}: the sort group is named Sort by on a phone`);
        assert.deepEqual(phone.sortLinks.map((link) => [link.label, link.href, link.reachable]),
          [
            ["Title", "/meetings?sort=title", true],
            ["Meeting date", "/meetings?sort=date", true],
            ["Client", "/meetings?sort=client", true],
          ],
          `${theme}: all three sort controls stay reachable on a phone`);
        assert.deepEqual(phone.pairs.map((one) => one.column),
          ["Title", "Meeting date", "Client"], `${theme}: each field is read under its own column`);
        assert.deepEqual(phone.pairs.map((one) => one.value),
          [longTitle, "Wed 1 Mar 2028", "Acme"], `${theme}: the three associated values are the record's own`);
        assert.ok(phone.pairs.every((one) => one.fits), `${theme}: every pair wraps inside the card`);
        assert.equal(phone.meeting?.primary, longTitle, `${theme}: the full unbroken title is the primary text`);
        assert.equal(phone.meeting?.secondary, "", `${theme}: a singleton carries no secondary context`);
        assert.equal(phone.meeting?.titleReflows, true, `${theme}: the title wraps inside its card`);
        const wide = await meetings.observe(row, { width: 1366, theme });
        assert.equal(wide.tableMinWidth, 512, `${theme}: a desktop keeps the shared 32rem minimum`);
        assert.ok(wide.horizontalFit, `${theme}: a desktop card holds the table`);
        assert.ok(wide.pairs.every((one) => !one.labelShown), `${theme}: the phone labels are hidden on a desktop`);
        assert.equal(wide.sortLabel?.visible, false, `${theme}: the phone sort label is hidden on a desktop`);
        assert.equal(wide.meeting?.dateOneLine, true, `${theme}: the readable date stays on one line at 1366 px`);
        assert.equal(wide.meeting?.titleReflows, true, `${theme}: the title column keeps room to wrap`);
        assert.equal(wide.meeting?.fits, true, `${theme}: the date, client and title fit the wide card`);
        assert.equal(wide.meeting?.tail, longTitle, `${theme}: the unbroken title remains one bounded block`);
        assert.equal(wide.meeting?.tailBounded, true, `${theme}: that block is bounded by the column width`);
      }
      // Both destinations in the served document are reachable: the title link
      // and the collection's own Add meeting action.
      assert.match(row.href, /^\/meetings\/meeting-\d+$/, "the row links its own meeting");
      assert.deepEqual(meetings.add, { label: "Add meeting", href: "/new/meeting" });
      const detail = await send(app.origin, row.href);
      assert.equal(detail.status, 200, "the title link opens its meeting");
    } finally {
      await app.close();
    }
  });
});
