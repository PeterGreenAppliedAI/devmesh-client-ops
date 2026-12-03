import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, PAGE_HEADERS, renderPage } from "../src/html.ts";
import { BOARD_STYLE } from "../src/kanban-pages.ts";
import { renderLayoutDocument, type LayoutContext } from "../src/layout.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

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

/** Every inline stylesheet of a document, in document order. */
function styleBlocks(html: string): string[] {
  return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
}

/** The minimum layout context: no clients and no ancestry. */
const EMPTY_LAYOUT: LayoutContext = { clients: [], ancestry: [] };

/**
 * The regression fixture's stored values: exactly 200 characters, one unbroken
 * token each (no space, no hyphen, no slash), so any place that refuses to
 * wrap them would push the document wider than the viewport.
 */
const LONG_CLIENT_NAME = "Client" + "x".repeat(194);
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

/** The declaration block of a rule with this exact selector. */
function rule(style: string, selector: string): string {
  const start = style.indexOf(`${selector}{`);
  assert.ok(start >= 0, `stylesheet has a ${selector} rule`);
  const end = style.indexOf("}", start);
  return style.slice(start + selector.length + 1, end);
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
    // Light: an off-white warm grey ground, a white surface and one blue accent.
    assert.equal(tokens.base.get("--surface"), "#ffffff");
    assert.equal(tokens.base.get("--accent"), "#0b4f9c");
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
        !/^--(size|weight|space|line-height|prose)/.test(name),
    );
    // The dark block defines the colour tokens and nothing else.
    assert.deepEqual([...tokens.dark.keys()].sort(), colourNames.sort());
    for (const [name, value] of tokens.dark) {
      assert.match(value, /^#[0-9a-f]{6}$/, `${name} is a colour in dark`);
    }
    // Dark is a dark warm-neutral ground with a distinguishable surface.
    const darkGround = luminance(tokens.dark.get("--ground") ?? "#000000");
    const darkSurface = luminance(tokens.dark.get("--surface") ?? "#000000");
    assert.ok(darkGround < 0.05, "the dark ground is dark");
    assert.ok(darkSurface > darkGround && darkSurface < 0.1, "the dark surface stands off its ground");
  });

  it("keeps the type scale, weights and spacing scale of the UI standard", () => {
    const tokens = tokensOf(UI_STYLE);
    // A 16 px base with the fixed scale 13/14/16/20/24/30 px at default zoom.
    assert.equal(tokens.base.get("--size-base"), "1rem");
    const sizes = ["--size-xs", "--size-sm", "--size-base", "--size-md", "--size-lg", "--size-xl"].map((name) => {
      const value = tokens.base.get(name) ?? "";
      assert.match(value, /rem$/, `${name} is rem-based`);
      return Math.round(Number.parseFloat(value) * 16);
    });
    assert.deepEqual(sizes, [13, 14, 16, 20, 24, 30]);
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
    // One system sans stack, and prose limited to about 70 characters.
    assert.match(tokens.base.get("--font-sans") ?? "", /^system-ui,-apple-system/);
    assert.equal(tokens.base.get("--prose-measure"), "70ch");
    assert.match(declaration(rule(UI_STYLE, "p,li,dd"), "max-width"), /var\(--prose-measure\)/);
    // The shell's breakpoints are kept; the board's own are dimensions.
    assert.match(UI_STYLE, /@media \(min-width:901px\)/);
    assert.match(UI_STYLE, /@media \(max-width:400px\)/);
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
        const blocks = styleBlocks(html);
        assert.ok(blocks.length >= 1, `${name} has an inline stylesheet`);
        // The bare document and every contextual page emit the shared
        // stylesheet first, and the two shells' text is equal.
        assert.equal(blocks[0], UI_STYLE, `${name} emits the shared stylesheet as its base`);
        assert.ok(!html.includes("<link"), `${name} has no external asset`);
        assert.ok(!html.includes("<script"), `${name} has no script`);
      }
      // The bare document is the fallback shell: a main landmark and the
      // token-based page padding, not a literal margin.
      assert.match(bare.html, /<main id="main" class="bare"><h1>Example<\/h1>/);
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
      // The head emits the shared stylesheet once; the board's own addition is
      // inserted once inside the board body and declares no base tokens.
      assert.equal(blocks.length, 2, "the board emits the base stylesheet and its own addition");
      assert.equal(blocks[0], UI_STYLE, "the board's base stylesheet is the shared stylesheet");
      assert.equal(blocks[1], BOARD_STYLE, "the board's own addition is inserted once");

      const all = blocks.join("");
      const tokens = tokensOf(all);
      const count = (name: string, text: string): number =>
        (text.match(new RegExp(`(?:^|[;{])${name}:`, "g")) ?? []).length;
      const darkBlock = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(all);
      assert.ok(darkBlock !== null);
      for (const name of tokens.base.keys()) {
        assert.equal(count(name, all), 1 + (tokens.dark.has(name) ? 1 : 0), `${name} is defined once per theme`);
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
  it("authored color, font and spacing values in the shell are token-backed", () => {
    const declared = componentDeclarations(UI_STYLE);
    assert.ok(declared.length > 60, "the stylesheet has component rules");
    for (const text of declared) {
      const property = propertyOf(text);
      const value = valueOf(text);
      // A colour is always a token reference outside the palette itself.
      if (property === "color" || property === "background" || property === "outline-color") {
        assert.match(value, /^var\(--[a-z-]+\)$/, `${text} resolves through a colour token`);
        continue;
      }
      if (property === "font-family" || property === "font-size" || property === "font-weight") {
        // The root keeps the browser's own base size so a reader's font
        // preference still applies; every authored size is a token.
        if (property === "font-size" && value === "100%") continue;
        assert.match(value, /^var\(--[a-z-]+\)$/, `${text} resolves through a type token`);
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
    // A visible 3 px outline, 2 px off, on every interactive control: the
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
    // The neutral hover fill is scoped to secondary buttons alone.
    assert.ok(!/(?:^|[},])button:hover\{/.test(UI_STYLE), "no unscoped hover fill on every button");
    const hover = rule(
      UI_STYLE,
      "button:where(:not(.action-primary)):where(:not(.action-danger)):hover",
    );
    assert.match(declaration(hover, "background"), /var\(--surface-muted\)/);
    assert.ok(!/\.action-primary:hover\{background:var\(--surface-muted\)/.test(UI_STYLE));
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
    assert.equal(declaration(rule(UI_STYLE, 'form[action="/clients/new"] button[type=submit]'), "min-height"), "44px");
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
    // The one filled primary action is the New client submit, on the accent.
    const newClient = rule(UI_STYLE, 'form[action="/clients/new"] button[type=submit]');
    assert.match(declaration(newClient, "background"), /var\(--accent\)/);
    assert.match(declaration(newClient, "color"), /var\(--on-accent\)/);
    // The current navigation item and the skip link use the accent too.
    assert.match(declaration(rule(UI_STYLE, ".primary-nav a[aria-current=page]"), "background"), /var\(--accent\)/);
    assert.match(declaration(rule(UI_STYLE, ".skip-link:link,.skip-link:visited"), "background"), /var\(--accent\)/);
    assert.match(declaration(rule(UI_STYLE, ".action-danger"), "color"), /var\(--danger-text\)/);
    // The skip link still reveals on focus, and the layout keeps no overlay.
    assert.equal(declaration(rule(UI_STYLE, ".skip-link"), "position"), "absolute");
    assert.equal(declaration(rule(UI_STYLE, ".skip-link:focus"), "top"), "var(--space-2)");
    assert.ok(!/position:fixed/.test(UI_STYLE));
  });

  it("every board declaration resolves through the shared tokens in both themes", () => {
    const tokens = tokensOf(UI_STYLE);
    const declared = componentDeclarations(BOARD_STYLE);
    assert.ok(declared.length > 30, "the board addition has rules");
    // The board uses only shared tokens: nothing it names is undefined.
    for (const name of new Set([...BOARD_STYLE.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]))) {
      assert.ok(tokens.base.has(name), `BOARD_STYLE uses the shared token ${name}`);
    }
    // The board addition itself authors no literal colour: every colour it
    // names is a reference to a shared token.
    assert.ok(!/#[0-9a-f]{6}/.test(BOARD_STYLE), "BOARD_STYLE holds no literal colour");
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
          assert.ok([13, 14, 16, 20, 24, 30].includes(pxOf(value)), `board type scale in ${theme}: ${value}`);
        }
        if (property === "font-weight") assert.match(value, /^(400|600|700)$/, `board weights in ${theme}`);
        if (/^(padding|margin|gap)/.test(property)) {
          for (const part of value.split(/\s+/)) {
            assert.ok([0, 4, 8, 12, 16, 24, 32, 48].includes(pxOf(part)), `board spacing in ${theme}: ${part}`);
          }
        }
      }
    }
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
      assert.equal(resolve(declaration(currentVisited, "color"), map), resolve("var(--on-accent)", map));
      const visited = rule(UI_STYLE, "a:visited");
      assert.ok(contrast(resolve(declaration(visited, "color"), map), resolve("var(--ground)", map)) >= 4.5);
      // The board keeps the same accent for its current scope.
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
  it("keeps four columns, the two- and one-column rules, full-width moves and status labels", () => {
    assert.match(BOARD_STYLE, /\.board\{[^}]*grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
    assert.match(BOARD_STYLE, /@media \(max-width:1000px\)\{\.board\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}\}/);
    assert.match(BOARD_STYLE, /@media \(max-width:560px\)\{\.board\{grid-template-columns:minmax\(0,1fr\)\}\}/);
    assert.match(BOARD_STYLE, /\.move-form button\{[^}]*width:100%/);
    // Status is never colour alone: every heading keeps its visible text label,
    // and the actionable states pair the info colour while waiting and done
    // take their own pairs.
    assert.match(BOARD_STYLE, /\.column-open h2,\.column-in_progress h2\{color:var\(--info-text\)\}/);
    assert.match(BOARD_STYLE, /\.column-waiting h2\{color:var\(--warning-text\)\}/);
    // The actionable in-progress column shares the info pair with its heading.
    assert.match(BOARD_STYLE, /\.column-in_progress\{border-top:var\(--space-1\) solid var\(--info-line\)\}/);
    assert.match(BOARD_STYLE, /\.column-done h2\{color:var\(--success-text\)\}/);
    assert.match(BOARD_STYLE, /\.column-waiting \.badge\{[^}]*var\(--warning-bg\)/);
    assert.match(BOARD_STYLE, /\.column-done \.badge\{[^}]*var\(--success-bg\)/);
    // Long names wrap and grid children shrink.
    assert.match(BOARD_STYLE, /\.board-column\{[^}]*overflow-wrap:anywhere/);
    assert.match(BOARD_STYLE, /\.board-card \.card-fields dd\{[^}]*min-width:0/);
    assert.match(UI_STYLE, /\.row>\*\{min-width:0;overflow-wrap:anywhere\}/);
    assert.match(UI_STYLE, /\.grid>\*\{min-width:0\}/);
    assert.match(UI_STYLE, /\.table-scroll\{[^}]*overflow-x:auto/);
    assert.match(UI_STYLE, /\.table-scroll\{[^}]*padding:var\(--space-2\)/);
  });

  it("outlines a secondary action link in the bare fixture", () => {
    // The bare fixture carries the outlined link and the shared stylesheet
    // gives it the same complete border as an ordinary button.
    const bare = renderPage(
      "Example",
      '<a class="action-secondary" href="/due">Open Due</a>',
    );
    assert.ok(bare.html.includes('<a class="action-secondary" href="/due">Open Due</a>'));
    assert.ok(bare.html.includes(UI_STYLE), "the bare fixture carries the shared stylesheet");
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
 * The board's column count at a viewport width, read from the CSS the board
 * actually emits: the base grid declaration, with every max-width media rule
 * whose condition holds at that width applied in source order.
 */
function boardColumnsAt(width: number): number {
  const grid = /\.board\{([^}]*grid-template-columns:[^}]*)\}/.exec(BOARD_STYLE);
  assert.ok(grid !== null, "the board declares a grid");
  let columns = grid[1];
  for (const match of BOARD_STYLE.matchAll(/@media \(max-width:(\d+)px\)\{\.board\{([^}]*)\}\}/g)) {
    if (width <= Number(match[1])) columns = match[2];
  }
  const repeat = /repeat\((\d+),/.exec(columns);
  if (repeat !== null) return Number(repeat[1]);
  assert.match(columns, /minmax\(0,1fr\)/, "the narrow rule is one shrinkable column");
  return 1;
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
  it("computes one, two and four board columns at the specified widths", () => {
    // The board's own grid: four columns, two at 800, one at 390.
    assert.equal(boardColumnsAt(1366), 4, "four columns at 1366 px");
    assert.equal(boardColumnsAt(1000), 2, "two columns at 1000 px");
    assert.equal(boardColumnsAt(800), 2, "two columns at 800 px");
    assert.equal(boardColumnsAt(560), 1, "one column at 560 px");
    assert.equal(boardColumnsAt(390), 1, "one column at 390 px");
    assert.equal(boardColumnsAt(360), 1, "one column at 360 px");
    // The shell keeps its phone menu below 901 px and its sidebar above it, so
    // the existing 360/1280 checks still hold. Both queries are top level: the
    // desktop block closes immediately after its last rule, so no later rule
    // is nested inside it.
    const desktop = topLevelQuery(UI_STYLE, "(min-width:901px)");
    const phone = topLevelQuery(UI_STYLE, "(max-width:400px)");
    assert.match(UI_STYLE, /\.masthead \.phone-menu\{display:none\}/);
    assert.match(UI_STYLE, /\.sidebar\{display:block/);
    const sidebarRule = ".sidebar .primary-nav ul{margin-top:var(--space-0)}";
    const sidebarEnd = UI_STYLE.indexOf(sidebarRule, desktop);
    assert.ok(sidebarEnd > desktop, "the desktop query holds the sidebar rule");
    assert.ok(sidebarEnd + sidebarRule.length < phone, "the phone query follows the desktop one");
    assert.equal(
      UI_STYLE.slice(sidebarEnd, sidebarEnd + sidebarRule.length + 1),
      `${sidebarRule}}`,
      "the desktop media block closes immediately after the sidebar rule",
    );
    // The phone query's payload is the 12 px gutter rule, and the sheet's
    // braces balance, so nothing after it is trapped inside another block.
    assert.equal(
      UI_STYLE.slice(phone, UI_STYLE.indexOf("}}", phone) + 2),
      "@media (max-width:400px){.layout{padding:var(--space-0) var(--space-3) var(--space-8)}}",
      "the phone query narrows the shell gutters to 12 px",
    );
    assert.equal(atTopLevel(UI_STYLE, UI_STYLE.length), true, "the stylesheet closes every block");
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
      assert.ok(!/text-overflow:ellipsis|white-space:nowrap|overflow:hidden/.test(resolved), "no clipping");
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
    assert.match(UI_STYLE, /p,li,dd\{max-width:var\(--prose-measure\)\}/);
    assert.match(UI_STYLE, /table\{width:100%/);
    assert.match(UI_STYLE, /\.grid\{display:grid/);
    assert.match(BOARD_STYLE, /\.board-card (p|dd)/);
    assert.match(BOARD_STYLE, /\.board-card p,\.board-card dd,\.board-card dt\{max-width:none\}/);
    assert.match(UI_STYLE, /main\.bare\{max-width:none/);
  });

  it("carries no UI-21 effect: no gradient, glow, glass, shadow, hero, image, emoji or animation", () => {
    for (const style of [UI_STYLE, BOARD_STYLE]) {
      assert.ok(!/gradient/i.test(style));
      assert.ok(!/box-shadow|text-shadow|drop-shadow|filter:/i.test(style));
      assert.ok(!/backdrop-filter|opacity:/i.test(style));
      assert.ok(!/@keyframes|animation|transition/i.test(style));
      assert.ok(!/url\(/.test(style));
      assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(style));
      assert.ok(!/position:fixed/.test(style));
    }
    // The bare fixture offers the reusable selectors the shared stylesheet
    // provides for surfaces, rows, scroll containers, badges and actions.
    const bare = renderPage("Example", '<div role="alert">x</div><span class="badge">open</span>');
    assert.ok(bare.html.includes(UI_STYLE));
    for (const selector of [
      ".summary", ".section", ".row", ".table-scroll", ".badge", ".badge-info", ".badge-success",
      ".badge-warning", ".badge-danger", ".action-primary", ".action-secondary", ".action-danger",
      ".archive-notice", ".field-label", ".due-summary", ".due-row",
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

// ---------------------------------------------------------------------------
// Declaration counting, literal-colour rejection and the pre-token entry points
// ---------------------------------------------------------------------------

/** Every rule body of a stylesheet, tokens included, in source order. */
function ruleBodies(style: string): string[] {
  return [...style.matchAll(/\{([^}]*)\}/g)].map((match) => match[1]);
}

/**
 * The declarations of a stylesheet counted *before* they are converted to a
 * map: a rule that names the same property twice loses the earlier value in a
 * browser, so the count and the map must agree per rule.
 */
function declarationCounts(style: string): { readonly total: number; readonly repeated: string[] } {
  let total = 0;
  const repeated: string[] = [];
  for (const body of ruleBodies(style)) {
    const seen = new Map<string, number>();
    for (const part of body.split(";")) {
      const index = part.indexOf(":");
      if (index < 0) continue;
      const property = part.slice(0, index).trim();
      if (property === "") continue;
      total += 1;
      seen.set(property, (seen.get(property) ?? 0) + 1);
    }
    for (const [property, count] of seen) {
      if (count > 1) repeated.push(`${property} x${count}`);
    }
  }
  return { total, repeated };
}

/** Every literal colour a stylesheet names, however it spells it. */
function literalColours(style: string): string[] {
  const literals: string[] = [];
  for (const match of style.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) literals.push(match[0].toLowerCase());
  for (const match of style.matchAll(/\b(?:rgba?|hsla?)\([^)]*\)/gi)) literals.push(match[0]);
  // CSS named colours, minus the keywords that carry no colour of their own.
  const keywords = new Set(["transparent", "currentcolor", "inherit", "initial", "unset", "revert", "none", "auto"]);
  for (const match of style.matchAll(/\b(?:color|background|border|outline|fill|stroke)[a-z-]*:\s*([^;}]+)/gi)) {
    for (const word of match[1].split(/[\s,]+/)) {
      const lower = word.toLowerCase();
      if (/^[a-z]+$/.test(lower) && !keywords.has(lower) && !/^(solid|dashed|dotted|double|groove|ridge|inset|outset|thin|medium|thick|var|px|rem|em|ch|calc)$/.test(lower)) {
        // A bare word in a colour position is a named colour only if it is a
        // property name or a unit-free keyword we cannot place; keep it out of
        // the list unless it is a real CSS colour name.
        if (NAMED_COLOURS.has(lower)) literals.push(lower);
      }
    }
  }
  return literals;
}

/** The CSS named colours, as the palette has no bare-word colours at all. */
const NAMED_COLOURS = new Set([
  "black", "silver", "gray", "grey", "white", "maroon", "red", "purple", "fuchsia", "green", "lime",
  "olive", "yellow", "navy", "blue", "teal", "aqua", "orange", "gold", "pink", "brown", "tan", "beige",
]);

describe("ui-style: the sheet owns one declaration per property and one palette", () => {
  it("counts each declaration before mapping it, so no rule silently drops a value", () => {
    for (const [name, style] of [["shell", UI_STYLE] as const, ["board", BOARD_STYLE] as const]) {
      const counts = declarationCounts(style);
      assert.ok(counts.total > 20, `${name} stylesheet has declarations (${counts.total})`);
      assert.deepEqual(counts.repeated, [], `${name} stylesheet declares no property twice in one rule`);
      // The token block maps exactly as many declarations as it counts. The
      // default block is found at the sheet's own start and the dark override
      // inside its media query, so neither search swallows the other.
      const tokens = tokensOf(UI_STYLE);
      const lightBlock = /(?:^|[}]):root\{([^}]*)\}/.exec(UI_STYLE);
      const darkBlock = /@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}/.exec(UI_STYLE);
      assert.ok(lightBlock !== null && darkBlock !== null, "the sheet declares default tokens and one dark override");
      const roots = [lightBlock, darkBlock];
      assert.equal(
        declarationsOf(roots[0][1]).size,
        tokens.base.size,
        "counting the default block matches the token map",
      );
      assert.equal(
        declarationsOf(roots[1][1]).size,
        tokens.dark.size,
        "counting the dark block matches the token map",
      );
    }
    // The board's own addition counts no token declaration of its own.
    assert.equal(declarationsOf(BOARD_STYLE).size, 0, "the board addition declares no tokens");
    const boardCounts = declarationCounts(BOARD_STYLE);
    assert.equal(
      boardCounts.total,
      componentDeclarations(BOARD_STYLE).length,
      "every board declaration is counted once",
    );
  });

  it("rejects a literal colour outside the palette, in shorthands and var() fallbacks too", () => {
    const tokens = tokensOf(UI_STYLE);
    for (const theme of THEMES) {
      const map = themeTokens(tokens, theme);
      const palette = new Set([...map.values()].map((value) => value.toLowerCase()));
      const resolved = resolveStyle(UI_STYLE + BOARD_STYLE, map);
      // The palette itself is the only place a literal may appear: strip the
      // token blocks and every literal that remains must come from one.
      const withoutTokens = resolveStyle(
        UI_STYLE.replace(/(@media \(prefers-color-scheme:dark\)\{)?:root\{[^}]*\}/g, ""),
        map,
      );
      const declared = componentDeclarations(withoutTokens);
      const offenders: string[] = [];
      for (const text of declared) {
        for (const literal of literalColours(text)) {
          if (!palette.has(literal)) offenders.push(text);
        }
      }
      assert.deepEqual(offenders, [], `no component declaration names a colour outside the ${theme} palette`);
      // Shorthands: a border or outline that carries its own colour is a
      // literal only when it is not a token reference or a palette colour.
      for (const text of declared) {
        const property = propertyOf(text);
        const value = valueOf(text);
        if (!/^(border|outline)/.test(property)) continue;
        if (/#[0-9a-f]{3,8}\b/i.test(value)) {
          assert.ok(
            palette.has(value.match(/#[0-9a-fA-F]{3,8}\b/)?.[0].toLowerCase() ?? ""),
            `${text} takes its colour from the ${theme} palette`,
          );
        }
        assert.ok(!/\b(?:rgba?|hsla?)\(/i.test(value), `${text} uses no literal colour function`);
      }
      // Fallbacks: a `var()` fallback repeats a palette colour or does not
      // exist; the shipped sheet has none outside the palette and authors none
      // in a component rule, so a fallback cannot become a second palette.
      const fallbacks = [...withoutTokens.matchAll(/var\(--[a-z0-9-]+,\s*([^)]*)\)/g)].map((match) => match[1].trim());
      assert.deepEqual(fallbacks, [], `no component rule carries a var() fallback in ${theme}`);
      assert.ok(!/\bcolor\(|color-mix\(|oklch\(/i.test(resolved), "no second colour space");
      // Every token reference resolves: nothing is left pointing at nothing.
      assert.ok(!resolved.includes("var(--"), `every token resolves in ${theme}`);
    }
  });

  it("keeps the historical regression checks runnable through the pre-token entry points", async () => {
    // The stylesheet is read from the two renderer entry points that existed
    // before `src/ui-style.ts`, never from a module export, so the historical
    // checks run unchanged on a revision without the module (where they fail
    // on tokens and the dark override rather than on an import).
    const source = await readTestSource("test/ui-style.test.ts");
    assert.ok(!/from "\.\.\/src\/ui-style\.ts"/.test(source), "the stylesheet tests import no stylesheet module");
    assert.match(source, /import \{ escapeHtml, PAGE_HEADERS, renderPage \} from "\.\.\/src\/html\.ts"/);
    assert.match(source, /import \{ renderLayoutDocument, type LayoutContext \} from "\.\.\/src\/layout\.ts"/);
    assert.match(source, /function shellStyle\(\)/, "the stylesheet is read through the renderPage entry point");
    assert.match(source, /const UI_STYLE = shellStyle\(\)/, "every assertion reads that text");
    // The two-theme resolver lives on, unchanged in role: it is still built
    // from the emitted tokens and still measured per theme.
    const layout = await readTestSource("test/layout.test.ts");
    assert.match(layout, /prefers-color-scheme:dark/, "the layout tests keep the two-theme resolver");
    assert.match(layout, /contrast\(/, "the layout tests keep their contrast pairs");
    assert.match(layout, /4\.5/, "the layout tests keep their 4.5:1 threshold");
    assert.match(layout, /outline/, "the layout tests keep their focus check");
    // Both entry points still emit the identical sheet, which is what makes
    // the historical checks portable.
    const bare = styleBlocks(renderPage("Example", exampleBody()).html);
    const contextual = styleBlocks(renderLayoutDocument(EMPTY_LAYOUT, "Example", exampleBody()));
    assert.equal(bare[0], contextual[0], "both entry points emit the same text");
    assert.equal(bare[0], UI_STYLE);
  });

  it("measures the same outcomes in a browser through scripts/measure-rendered.mjs", async () => {
    // The Node suite can infer reflow and accent behaviour from declarations,
    // not observe it. The companion script observes it in a browser; this
    // check keeps the script present, wired to the same fixtures and covering
    // every acceptance outcome, so the measured claims stay reproducible.
    const script = await readTestSource("scripts/measure-rendered.mjs");
    const covered: Array<[string, RegExp]> = [
      ["the 200-character client name", /Client" \+ "x"\.repeat\(194\)/],
      ["the 200-character task title", /Task" \+ "y"\.repeat\(196\)/],
      ["the wide fixture table", /TABLE_COLUMN_PX = 180/],
      ["the bare Example fixture", /renderPage\("Example", exampleBody\(\)\)\.html/],
      ["the served routes", /"\/clients\/new", "\/due", "\/kanban"/],
      ["both system themes", /\["light", "dark"\]/],
      ["the 390, 800 and 1366 px widths", /\[390, 800, 1366\]/],
      ["computed styles", /getComputedStyle/],
      ["the painted background", /paintedBackground/],
      ["keyboard focus", /keyboard\.press\("Tab"\)/],
      ["scroll positions", /scrollLeft = scroller\.scrollWidth/],
      ["contrast measurement", /contrast\(foreground, background\)/],
      ["the accent override", /--accent:#7b2d8e/],
      ["the board column count", /grid-template-columns/],
      ["zero external requests", /page\.on\("request"/],
    ];
    for (const [feature, pattern] of covered) {
      assert.match(script, pattern, `the rendered measurement covers ${feature}`);
    }
    assert.match(script, /process\.exitCode = 1/, "a measured miss fails the script");
  });
});

/** Read one test or script file as source text. */
async function readTestSource(file: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(file, "utf8");
}
