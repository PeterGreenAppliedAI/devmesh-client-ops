/**
 * The client page against its approved mockup, and the two acceptance cases.
 *
 * Everything is read from the page the application serves: the hero's initials,
 * status, engagement count and Edit; the jump bar; the card order and each
 * card's icon header; the scoped project and engagement counts (D2); and the
 * December meeting's tile, title link and pencil (D3), followed end to end.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Locator } from "playwright-core";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ClientPage, type CountPhrase } from "./client-page.ts";
import { homeField, homeRowsOf, readHome } from "./home-groups.ts";
import { readForm } from "./form-page.ts";
import { readRecord } from "./record-page.ts";
import { attrOf, glyphIn, visibleText, type Page, type PageElement } from "./page-reader.ts";
import { effectiveCss, frameOf, pxOf, resolveValue, styleElement, themeTokens } from "./style-rules.ts";
import { icon } from "../src/ui-icons.ts";
import type { Client, Engagement, Meeting, Project, Task, WorkItem } from "../src/store.ts";
import { servedStyles } from "./stylesheet.ts";
import {
  browserStyles,
  computedColorAlpha,
  computedPixel,
  computedStyle,
  sameComputedColor,
  type BrowserPage,
} from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-acceptance-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(origin: string, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, origin), { method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

async function running(now?: () => Date): Promise<{ readonly origin: string; readonly store: Store; close(): Promise<void> }> {
  const store = await openStore(tempDir());
  const server = await startServer({
    store,
    port: 0,
    routes: now === undefined ? registerRoutes(store) : { ...registerRoutes(store), ...appRoutes(store, { now }) },
  });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** The page's main region, where its cards live. */
function mainBody(document: string): string {
  return /<main id="main">([\s\S]*?)<\/main>/.exec(document)?.[1] ?? "";
}

/** One `<section>` by the marker attribute it carries, whole. */
function sectionMarked(document: string, marker: string): string {
  const open = document.indexOf(`${marker} class=`);
  if (open < 0) return "";
  const start = document.lastIndexOf("<section", open);
  return document.slice(start, document.indexOf("</section>", open) + "</section>".length);
}

/** The readable text of a fragment, tags removed and entities decoded. */
function textOf(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** A `#rrggbb` colour's WCAG relative luminance. */
function luminance(hex: string): number {
  const channels = [0, 2, 4].map((offset) => {
    const value = Number.parseInt(hex.replace("#", "").slice(offset, offset + 2), 16) / 255;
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

/** The two themes every effective-style check is made in. */
const THEMES = ["light", "dark"] as const;

// ---------------------------------------------------------------------------
// Live browser observation of the client page's Meetings panel
// ---------------------------------------------------------------------------

/** The tolerance, in CSS pixels, that fractional layout rounding may spend. */
const LAYOUT_EPSILON = 0.5;

/** One measured rectangle in CSS pixels, in viewport coordinates. */
interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** One clipping ancestor and the padding box it clips its content to. */
interface Clip {
  readonly name: string;
  readonly box: Box;
}

/** Everything one live meeting row measures in one viewport and theme. */
interface RowGeometry {
  readonly row: Box;
  readonly title: Box;
  readonly pencil: Box;
  readonly glyph: Box;
  readonly fragments: readonly Box[];
  readonly clips: readonly Clip[];
  readonly viewport: { readonly width: number; readonly height: number };
}

/**
 * Measure one meeting row as the browser laid it out: the row itself, its
 * title link, its pencil link and the pencil glyph, every nonempty title text
 * fragment from `Range.getClientRects()` (a wrapped title yields one per line
 * or run), the viewport, and every ancestor that clips its content.
 *
 * This runs inside the page and reads only rendered geometry; it names no
 * class, simulates no rule and imposes no spacing expectation.
 */
function measureRowInPage(
  row: Element,
  hrefs: { readonly titleHref: string; readonly editHref: string },
): RowGeometry {
  const boxOf = (rect: DOMRect | DOMRectReadOnly): Box => ({
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  });
  const anchors = Array.from(row.querySelectorAll("a"));
  const title = anchors.find((anchor) => anchor.getAttribute("href") === hrefs.titleHref);
  const pencil = anchors.find((anchor) => anchor.getAttribute("href") === hrefs.editHref);
  if (title === undefined) throw new Error(`no anchor in the row leads to ${hrefs.titleHref}`);
  if (pencil === undefined) throw new Error(`no anchor in the row leads to ${hrefs.editHref}`);
  const svg = pencil.querySelector("svg");
  if (svg === null) throw new Error("the pencil anchor draws no glyph");

  const fragments: Box[] = [];
  const walker = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if ((node.textContent ?? "").trim() === "") continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
    }
  }

  const clips: Clip[] = [];
  for (let ancestor: Element | null = row.parentElement, index = 0;
    ancestor !== null;
    ancestor = ancestor.parentElement, index += 1) {
    const style = getComputedStyle(ancestor);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const rect = ancestor.getBoundingClientRect();
    const left = rect.left + ancestor.clientLeft;
    const top = rect.top + ancestor.clientTop;
    clips.push({
      name: `${ancestor.tagName.toLowerCase()}#${index}`,
      box: { left, top, right: left + ancestor.clientWidth, bottom: top + ancestor.clientHeight, width: ancestor.clientWidth, height: ancestor.clientHeight },
    });
  }

  return {
    row: boxOf(row.getBoundingClientRect()),
    title: boxOf(title.getBoundingClientRect()),
    pencil: boxOf(pencil.getBoundingClientRect()),
    glyph: boxOf(svg.getBoundingClientRect()),
    fragments,
    clips,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}

/** One box's containment inside another, allowing fractional layout rounding. */
function inside(inner: Box, outer: Box): boolean {
  return (
    inner.left >= outer.left - LAYOUT_EPSILON &&
    inner.right <= outer.right + LAYOUT_EPSILON &&
    inner.top >= outer.top - LAYOUT_EPSILON &&
    inner.bottom <= outer.bottom + LAYOUT_EPSILON
  );
}

/** True when two boxes share no area beyond fractional rounding. */
function clears(first: Box, second: Box): boolean {
  const apartHorizontally = first.right <= second.left + LAYOUT_EPSILON || first.left >= second.right - LAYOUT_EPSILON;
  const apartVertically = first.bottom <= second.top + LAYOUT_EPSILON || first.top >= second.bottom + LAYOUT_EPSILON;
  return apartHorizontally || apartVertically;
}

/** True when a box paints with nonzero width and height. */
function draws(box: Box): boolean {
  return box.width > 0 && box.height > 0;
}

/** One element's own class names, split as the markup writes them. */
function classesOf(element: PageElement): readonly string[] {
  return (attrOf(element, "class") ?? "").split(/\s+/).filter((name) => name !== "");
}

/** The one resolved stylesheet a served page applies, as the reader receives it. */
function pageStyle(document: string): string {
  const styles = servedStyles(document);
  assert.equal(styles.local.length, 0, "the served page adds no local stylesheet");
  return styles.shared;
}

/** The px length one effective declaration resolves to, failing when it is absent. */
function lengthIn(css: ReadonlyMap<string, string>, property: string, what: string): number {
  const value = css.get(property) ?? "";
  assert.notEqual(value, "", `${what} states ${property}`);
  return pxOf(value);
}

/**
 * The one element inside a scope whose own class list is exactly this name,
 * matched whole as the markup writes it, so `panelhead` never picks up a
 * longer class name that merely starts with it.
 */
function classed(page: Page, scope: PageElement | undefined, className: string): PageElement | undefined {
  const found = page
    .descendants(scope)
    .filter((element) => attrOf(element, "class") === className);
  return found.length === 1 ? found[0] : undefined;
}

/** One upper-pair card's raw browser readings, as Chromium serializes them. */
interface UpperCardReadings {
  readonly name: string;
  readonly heading: string;
  readonly marginTop: string;
  readonly paddingTop: string;
  readonly borderTopWidth: string;
  readonly borderTopStyle: string;
  readonly borderTopColor: string;
  readonly headMinBlockSize: string;
  readonly headBottomWidth: string;
  readonly headBottomStyle: string;
  readonly headBottomColor: string;
  readonly cardTopEdge: number;
  readonly headTop: number;
  readonly headBottom: number;
}

/** The two upper-pair cards, read by their panel marker. */
interface UpperPairReadings {
  readonly profile: UpperCardReadings;
  readonly engagements: UpperCardReadings;
}

/** Read one element's rendered top or bottom edge in viewport coordinates. */
function rectEdge(locator: Locator, edge: "top" | "bottom"): Promise<number> {
  return locator.evaluate((element, which) => element.getBoundingClientRect()[which], edge);
}

/**
 * Measure both upper-pair cards and their own header bars live: each card is
 * found by its panel marker and its header by the direct panel-head child, so
 * no class name or simulated rule takes part. Every style value is the raw
 * string the browser's own `getComputedStyle` returned.
 */
async function readUpperPair(view: BrowserPage): Promise<UpperPairReadings> {
  const read = async (key: "profile" | "engagements", heading: string): Promise<UpperCardReadings> => {
    const card = view.locator(`[data-panel="${key}"]`);
    assert.equal(await card.count(), 1, `the page carries exactly one ${key} card`);
    const head = card.locator(":scope > [data-panel-head]");
    assert.equal(await head.count(), 1, `${key}: the card opens on its own panel header`);
    const headHeading = head.locator("h2");
    assert.equal(await headHeading.count(), 1, `${key}: the header carries its one heading`);
    assert.equal(await headHeading.innerText(), heading, `${key}: the header names its card`);
    const cardStyle = await computedStyle(card, [
      "margin-top",
      "padding-top",
      "border-top-width",
      "border-top-style",
      "border-top-color",
    ]);
    const headStyle = await computedStyle(head, [
      "min-block-size",
      "border-bottom-width",
      "border-bottom-style",
      "border-bottom-color",
    ]);
    return {
      name: heading,
      heading: await headHeading.innerText(),
      marginTop: cardStyle["margin-top"] ?? "",
      paddingTop: cardStyle["padding-top"] ?? "",
      borderTopWidth: cardStyle["border-top-width"] ?? "",
      borderTopStyle: cardStyle["border-top-style"] ?? "",
      borderTopColor: cardStyle["border-top-color"] ?? "",
      headMinBlockSize: headStyle["min-block-size"] ?? "",
      headBottomWidth: headStyle["border-bottom-width"] ?? "",
      headBottomStyle: headStyle["border-bottom-style"] ?? "",
      headBottomColor: headStyle["border-bottom-color"] ?? "",
      cardTopEdge: await rectEdge(card, "top"),
      headTop: await rectEdge(head, "top"),
      headBottom: await rectEdge(head, "bottom"),
    };
  };
  return {
    profile: await read("profile", "Profile"),
    engagements: await read("engagements", "Engagements"),
  };
}

/**
 * The shared equal-divider requirement: a card's upper divider must weigh the
 * same as the divider beneath its own header. Both readings are the browser's
 * raw strings, so a zero width is `0px` and is rejected against the header's
 * `1px`.
 */
function assertEqualDivider(theme: string, card: UpperCardReadings): void {
  const cardWidth = computedPixel(card.borderTopWidth, `${theme} ${card.name}'s top border`);
  const headWidth = computedPixel(card.headBottomWidth, `${theme} ${card.name}'s header divider`);
  assert.equal(
    cardWidth,
    headWidth,
    `${theme}: ${card.name}'s upper divider must match the divider beneath its header ` +
      `(card ${card.borderTopWidth}, header ${card.headBottomWidth})`,
  );
}

/**
 * Assert every upper-pair requirement for one theme against the browser's own
 * measurements: no top spacing, 64 px minimum header bars, visible nontransparent
 * dividers of equal weight and exactly 1 px each, and aligned rendered tops.
 */
async function assertUpperPair(view: BrowserPage, theme: string): Promise<void> {
  const readings = await readUpperPair(view);
  for (const card of [readings.profile, readings.engagements]) {
    const name = card.name;
    assert.equal(computedPixel(card.marginTop, `${theme} ${name} margin-top`), 0,
      `${theme}: ${name} takes no top margin of its own`);
    assert.equal(computedPixel(card.paddingTop, `${theme} ${name} padding-top`), 0,
      `${theme}: ${name} pads above its header evenly`);
    assert.notEqual(card.borderTopStyle, "none", `${theme}: ${name} keeps a visible top border`);
    assert.notEqual(card.borderTopStyle, "hidden", `${theme}: ${name}'s top border paints`);
    assert.ok(computedColorAlpha(card.borderTopColor) > 0,
      `${theme}: ${name}'s top divider is visible, not transparent (${card.borderTopColor})`);
    assert.equal(computedPixel(card.headMinBlockSize, `${theme} ${name}'s header min-block-size`), 64,
      `${theme}: the 64 px header bar`);
    assert.notEqual(card.headBottomStyle, "none", `${theme}: ${name}'s header keeps a visible divider`);
    assert.notEqual(card.headBottomStyle, "hidden", `${theme}: ${name}'s header divider paints`);
    assert.ok(computedColorAlpha(card.headBottomColor) > 0,
      `${theme}: ${name}'s header divider is visible, not transparent (${card.headBottomColor})`);
    assertEqualDivider(theme, card);
    assert.equal(computedPixel(card.borderTopWidth, `${theme} ${name}'s top border`), 1,
      `${theme}: ${name}'s upper divider is exactly 1 px`);
    assert.equal(computedPixel(card.headBottomWidth, `${theme} ${name}'s header divider`), 1,
      `${theme}: ${name}'s header divider is exactly 1 px`);
    assert.ok(
      sameComputedColor(card.borderTopColor, card.headBottomColor),
      `${theme}: ${name}'s upper divider matches its header divider's colour ` +
        `(${card.borderTopColor} vs ${card.headBottomColor})`,
    );
  }
  // Both cards and both header bars share one rendered top and one header bar
  // height, so neither card lifts its own divider above its neighbour's.
  assert.equal(readings.profile.heading, "Profile", `${theme}: the first card is Profile`);
  assert.equal(readings.engagements.heading, "Engagements", `${theme}: the second card is Engagements`);
  assert.ok(
    Math.abs(readings.profile.cardTopEdge - readings.engagements.cardTopEdge) <= LAYOUT_EPSILON,
    `${theme}: the pair shares its top edge (${readings.profile.cardTopEdge} vs ${readings.engagements.cardTopEdge})`,
  );
  assert.ok(
    Math.abs(readings.profile.headTop - readings.engagements.headTop) <= LAYOUT_EPSILON,
    `${theme}: the pair's header bars start together (${readings.profile.headTop} vs ${readings.engagements.headTop})`,
  );
  assert.ok(
    Math.abs(readings.profile.headBottom - readings.engagements.headBottom) <= LAYOUT_EPSILON,
    `${theme}: the pair's header bars end together (${readings.profile.headBottom} vs ${readings.engagements.headBottom})`,
  );
}


/**
 * The approved mockup's own composition as stored records: Northwind Advisory
 * as the first client of a fresh store, its five profile fields, one planned
 * engagement with its planned project, dated tasks covering every workflow
 * status, the mockup's two meetings and its two open decisions. Every value is a
 * stored value, so the
 * page under test renders records rather than a fixture's markup.
 */
async function northwind(store: Store): Promise<{
  readonly client: Client;
  readonly engagement: Engagement;
  readonly project: Project;
  readonly open: Task;
  readonly inProgress: Task;
  readonly waiting: Task;
  readonly done: Task;
  readonly meeting: Meeting;
  readonly kickoff: Meeting;
  readonly decision: WorkItem;
  readonly regionalSplit: WorkItem;
}> {
  const client = await store.createClient({
    name: "Northwind Advisory",
    background: "A synthetic client for trying the app.",
    contacts: "Sample contacts",
    stakeholders: "Sample stakeholders",
    requirements: "Sample requirements",
    objectives: "Grow recurring revenue",
  });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Q1 growth plan",
    status: "planned",
  });
  const project = await store.createProject({
    engagementId: engagement.id,
    name: "Pricing review",
    status: "planned",
  });
  const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
  const open = await store.createTask({
    ...base,
    title: "Draft the quarterly plan",
    owner: "Sam Rivera",
    priority: "high",
    status: "open",
    dueDate: "2001-12-02",
  });
  const inProgress = await store.createTask({
    ...base,
    title: "Collect last year's figures",
    owner: "Ana Cole",
    priority: "low",
    status: "in_progress",
    dueDate: "2001-12-09",
  });
  const waiting = await store.createTask({
    ...base,
    title: "Wait for the finance sign-off",
    owner: "Lee Park",
    priority: "low",
    status: "waiting",
    dueDate: "2001-12-18",
  });
  const done = await store.createTask({ ...base, title: "Close out the pricing sheet", status: "done" });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Weekly check-in",
    date: "2026-12-03",
  });
  const kickoff = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Kickoff with the leadership team",
    date: "2026-12-03",
  });
  const decision = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "decision",
    title: "Pricing sheet is out of date",
    state: "open",
  });
  const regionalSplit = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "decision",
    title: "Decide on the regional split",
    state: "open",
  });
  return {
    client,
    engagement,
    project,
    open,
    inProgress,
    waiting,
    done,
    meeting,
    kickoff,
    decision,
    regionalSplit,
  };
}

describe("client page: the approved mockup, component for component", () => {
  it("draws the Northwind profile, its cards, rows and their stored statuses", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const main = mainBody(page.body);
      const read = new ClientPage(page.body);

      // The contour banner: decorative artwork, the NA tile, the Client profile
      // label, the one h1, the Active status, the visible engagement count and
      // the trailing pencil Edit client action.
      const hero = read.header;
      assert.ok(hero !== undefined, "the page opens on its composed client header");
      const artwork = read.page
        .descendants(hero!.element)
        .find((element) => element.tag === "svg" && element.attrs.some((one) => one.name === "class" && one.value === "waves"));
      assert.ok(artwork !== undefined, "the hero carries its decorative artwork");
      assert.match(artwork!.outer, /viewBox="0 0 240 180"/, "the artwork is the reference's own box");
      assert.equal(
        read.page.descendants(artwork!).filter((element) => element.tag === "path").length,
        31,
        "the artwork is the reference's closely spaced contour paths",
      );
      assert.equal(hero!.initials, "NA", "the initials are decorative, from the stored name");
      assert.equal(hero!.type, "Client profile");
      assert.equal(hero!.name, "Northwind Advisory", "the hero carries the one h1");
      assert.equal(hero!.status, "Active", "the hero badges the stored status");
      assert.equal(hero!.engagementCount, 1, "the hero states the visible engagement count");
      assert.equal(hero!.edit?.label, "Edit client");
      assert.equal(hero!.edit?.href, `${path}/edit`);

      // The jump bar: Profile, Work, Meetings and the client's own board — the
      // board link is one anchor with a glyph on each side of its label.
      assert.deepEqual(
        read.jump.map((entry) => [entry.label, entry.href]),
        [
          ["Profile", "#profile"],
          ["Work", "#work"],
          ["Meetings", "#meetings"],
          ["Client board", `${path}/kanban`],
        ],
      );
      assert.deepEqual(
        { label: read.boardLink?.label, href: read.boardLink?.href, before: read.boardLink?.before, after: read.boardLink?.after },
        { label: "Client board", href: `${path}/kanban`, before: 1, after: 1 },
        "the board link carries its glyphs",
      );
      for (const href of ["#profile", "#work", "#meetings"]) {
        assert.ok(read.jumpTarget(href) !== undefined, `${href} lands on a real section`);
      }

      // The shell's breadcrumb is the whole known chain, in order: the client
      // page keeps its own ancestry anchor once, with the stored name as its
      // readable label and its own detail page as its destination.
      assert.deepEqual(
        read.location.map((entry) => [entry.label, entry.href]),
        [
          ["Workspace", ""],
          ["Clients", ""],
          ["Northwind Advisory", path],
        ],
        "the breadcrumb is Workspace, Clients, then this client",
      );
      // That third entry is a real link, not a label: the reader can follow it.
      const here = await send(server.origin, path);
      assert.equal(here.status, 200, "the ancestry destination opens the client's own page");
      assert.ok(textOf(mainBody(here.body)).includes("Client profile"), "it opens the client detail page");

      // The D8 presentation, checked in the emitted CSS at both widths rather
      // than from the markup, because the href alone cannot tell the mockup's
      // `Workspace › Clients` at rest from the visible-link exception. The
      // stylesheet keeps the client crumb's anchor wrapping inside its row at
      // rest in both themes, and gives it the shared focus indicator when a
      // keyboard reader reaches it, so the stored name stays readable either
      // way. No rule here narrows the anchor to nothing at a desktop width.
      const style = pageStyle(page.body);
      const crumbAnchor = read.page.elements.find(
        (element) =>
          element.tag === "a" &&
          visibleText(element) === "Northwind Advisory" &&
          element.ancestors.some((one) => one.tag === "nav" && attrOf(one, "aria-label") === "Location"),
      );
      assert.ok(crumbAnchor !== undefined, "the Location row carries the client anchor");
      for (const theme of THEMES) {
        for (const width of [390, 1366]) {
          const atRest = effectiveCss(style, frameOf(crumbAnchor!), { width, theme });
          assert.equal(atRest.get("overflow-wrap"), "anywhere", `${theme} ${width}: the client name wraps rather than being cut`);
          assert.equal(atRest.get("max-width"), "100%", `${theme} ${width}: the anchor stays inside its row`);
          // The shared focus rule supplies the visible 3 px indicator with a
          // 2 px offset; an unfocused anchor draws none, so the outline is the
          // keyboard reader's cue and never a resting decoration.
          const focused = effectiveCss(
            style,
            styleElement("a", {
              classes: classesOf(crumbAnchor!),
              attrs: Object.fromEntries(crumbAnchor!.attrs.map((one) => [one.name, one.value])),
              states: ["focus-visible"],
              parent: frameOf(crumbAnchor!).parent,
            }),
            { width, theme },
          );
          assert.match(focused.get("outline") ?? "", /^3px solid /, `${theme} ${width}: the 3 px focus outline`);
          assert.equal(lengthIn(focused, "outline-offset", `${theme} ${width} focused crumb`), 2, `${theme} ${width}: the 2 px offset`);
          assert.equal(atRest.get("outline"), undefined, `${theme} ${width}: no resting outline`);
        }
      }

      // The card order: Profile beside Engagements, Current tasks and the work
      // groups on the left, Meetings above Decisions on the right, then Record
      // management last.
      assert.deepEqual(
        read.sections.map((section) => section.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
      );
      const at = (marker: string): number => main.indexOf(`${marker} class=`);
      assert.ok(at('data-panel="profile"') < at('data-panel="engagements"'), "Profile leads the upper pair");
      assert.ok(at('data-work-group="current-tasks"') < at('data-panel="meetings"'), "Current tasks leads the lower grid");
      assert.ok(at('data-panel="meetings"') < at('data-work-group="decisions"'), "Meetings sits above Decisions");
      assert.ok(at('data-work-group="decisions"') < at('data-panel="record-management"'), "Record management is last");

      // Each card states its own decorative glyph in its own header. Record
      // management is the page's footer rather than a card: the archive glyph
      // rides its own disclosure below a plain section heading.
      for (const section of read.sections.filter((one) => one.title !== "Record management")) {
        const head = read.page
          .descendants(section.element)
          .find((element) => attrOf(element, "class") === "panelhead");
        assert.ok(head !== undefined, `${section.title} opens on its own panel header`);
        assert.ok(
          visibleText(read.page.descendants(head).find((element) => element.tag === "h2")) !== "",
          `${section.title}'s header names it`,
        );
        const iconTile = read.page.descendants(head).find((element) => attrOf(element, "class") === "head-icon");
        assert.ok(iconTile !== undefined, `${section.title} has one icon heading`);
        assert.equal(
          read.page
            .descendants(iconTile)
            .filter((element) => element.tag === "svg" && attrOf(element, "aria-hidden") !== undefined).length,
          1,
          `${section.title}'s own header carries one decorative SVG`,
        );
      }

      // Record management stays the footer: a plain section heading, then the
      // archive glyph inside the disclosure summary, before its own label.
      const footer = sectionMarked(main, 'data-panel="record-management"');
      assert.match(footer, /<h2>Record management<\/h2>/, "the footer names itself once");
      assert.doesNotMatch(footer, /class="panelhead"/, "the footer is not a sixth card");
      const footerSummary = read.page
        .descendants(read.management!.element)
        .find((element) => element.tag === "summary");
      assert.ok(footerSummary !== undefined, "the footer offers its archiving disclosure");
      const labelAt = footerSummary!.children.findIndex((child) => visibleText(child) === "Archive client");
      assert.notEqual(labelAt, -1, "the disclosure summary carries the Archive client label");
      assert.equal(
        footerSummary!.children
          .slice(0, labelAt)
          .filter((child) => child.tag === "svg" && attrOf(child, "aria-hidden") !== undefined).length,
        1,
        "the archive icon rides the disclosure summary before its label",
      );
      assert.match(
        footer,
        /<summary><svg class="ico"[^>]*>[\s\S]*?<\/svg><span>Archive client<\/span>/,
        "the archive icon precedes the summary's own label",
      );

      // The five profile facts, as labelled values in stored order.
      assert.deepEqual(
        read.profile.map((fact) => [fact.label, fact.value]),
        [
          ["Background", "A synthetic client for trying the app."],
          ["Contacts", "Sample contacts"],
          ["Stakeholders", "Sample stakeholders"],
          ["Requirements", "Sample requirements"],
          ["Objectives", "Grow recurring revenue"],
        ],
      );

      // The one engagement row: its linked name and Planned badge, the Project
      // inset with the folder-linked Pricing review and its four counts, then
      // its scoped Add project.
      const row = read.engagement(w.engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      assert.equal(row.name, "Q1 growth plan");
      assert.equal(row.href, `/engagements/${w.engagement.id}`);
      assert.equal(row.status, "Planned");
      assert.deepEqual(row.projects.map((one) => [one.name, one.status]), [["Pricing review", "Planned"]]);
      assert.equal(row.project(w.project.id)?.href, `/projects/${w.project.id}`);
      assert.deepEqual(row.project(w.project.id)?.counts.map((one) => [one.count, one.wording]), [
        [1, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ]);
      assert.deepEqual(row.tally, [], "one project covering all tasks states the counts once");
      assert.deepEqual(row.statusBadge, { word: "Planned", tone: "neutral" }, "the engagement badges its own stored status");
      // The two Add actions are read from the panel and the engagement that own
      // them: Add engagement from the Engagements panel, Add project from
      // inside its own engagement row.
      const engagementsPanel = read.section("engagements");
      assert.ok(engagementsPanel !== undefined, "the Engagements panel is read by its own key");
      assert.equal(engagementsPanel!.title, "Engagements");
      assert.equal(engagementsPanel!.link("Add engagement")?.href, `${path}/engagements/new`);
      assert.equal(row.addProject?.label, "Add project");
      assert.equal(row.addProject?.href, `/engagements/${w.engagement.id}/projects/new`);

      // D2: each linked name opens its own detail page, and each separate Add
      // opens the creation form for the parent it was opened from. The project
      // name is the one anchor of its own card, so no other link stands in.
      const projectCard = read.page
        .descendants(row.element)
        .find((element) => element.attrs.some((one) => one.name === "data-project-row"));
      assert.ok(projectCard !== undefined, "the project card is marked where it is rendered");
      const projectAnchor = read.page.links(projectCard).filter((anchor) => visibleText(anchor) === "Pricing review");
      assert.equal(projectAnchor.length, 1, "the project card links its own stored name once");
      const engagementPage = await send(server.origin, row.href);
      assert.equal(engagementPage.status, 200, "the engagement name opens its detail page");
      assert.ok(textOf(mainBody(engagementPage.body)).includes("Q1 growth plan"), "which names the stored engagement");
      const projectPage = await send(server.origin, projectAnchor[0]!.href ?? "");
      assert.equal(projectPage.status, 200, "the project name opens its detail page");
      assert.ok(textOf(mainBody(projectPage.body)).includes("Pricing review"), "which names the stored project");
      const addEngagement = await send(server.origin, engagementsPanel!.link("Add engagement")!.href);
      assert.equal(addEngagement.status, 200, "Add engagement opens its creation form");
      const engagementForm = readForm(addEngagement.body);
      assert.equal(engagementForm.action, "/engagements/new", "the engagement form posts to the collection");
      assert.equal(engagementForm.method, "post");
      assert.equal(engagementForm.control("clientId")?.value, w.client.id, "the form carries the client it was opened from");
      assert.notEqual(engagementForm.visible("name"), undefined, "the form asks for the engagement name");
      const addProject = await send(server.origin, row.addProject!.href);
      assert.equal(addProject.status, 200, "Add project opens its creation form");
      const projectForm = readForm(addProject.body);
      assert.equal(projectForm.action, "/projects/new", "the project form posts to the collection");
      assert.equal(projectForm.method, "post");
      assert.equal(projectForm.control("engagementId")?.value, w.engagement.id, "the form carries the engagement it was opened from");
      assert.notEqual(projectForm.visible("name"), undefined, "the form asks for the project name");

      // The Current tasks card: a filled Add task, then one row per unfinished
      // task — linked title and named pencil above owner, priority, status and
      // date, with the urgency beneath a past-due row.
      const tasks = read.section("current-tasks");
      assert.ok(tasks !== undefined);
      assert.equal(tasks!.link("Add task")?.href, `/new/task?client=${w.client.id}`);
      assert.deepEqual(
        tasks!.rows.map((one) => one.id),
        [w.open.id, w.inProgress.id, w.waiting.id],
        "the done task is not a current task",
      );
      const openRow = tasks!.row(w.open.id);
      assert.ok(openRow !== undefined);
      assert.equal(openRow!.title, "Draft the quarterly plan");
      assert.equal(openRow!.href, `/tasks/${w.open.id}`);
      assert.equal(openRow!.owner, "Sam Rivera", "the owner is read inside its own fact");
      assert.equal(openRow!.ownerInitials, "SR", "the owner fact carries the decorative initials beside the name");
      // The initials tile and the stored name share one owner container, so a
      // person reads the avatar beside the name rather than in a row of its own.
      const ownerFact = openRow!.page
        .within(openRow!.content, "data-fact")
        .find((element) => attrOf(element, "data-fact") === "owner");
      assert.ok(ownerFact !== undefined, "the owner fact is marked where it is rendered");
      const ownerContainer = ownerFact!.ancestors.find((element) =>
        (attrOf(element, "class") ?? "").split(/\s+/).includes("owner"),
      );
      assert.ok(ownerContainer !== undefined, "the owner fact sits inside the owner container");
      assert.equal(
        visibleText(openRow!.page.descendants(ownerContainer).find((element) =>
          (attrOf(element, "class") ?? "").split(/\s+/).includes("avatar"),
        )),
        "SR",
        "the decorative initials sit inside that same owner container",
      );
      assert.equal(openRow!.priority, "High");
      assert.equal(openRow!.priorityGlyph, "high", "the stored high priority draws the chevrons");
      assert.equal(openRow!.status, "Open");
      assert.equal(openRow!.datetime, "2001-12-02", "the date is a readable calendar day");
      assert.equal(openRow!.editHref, `/tasks/${w.open.id}/edit`);
      assert.equal(openRow!.editName, "Edit Draft the quarterly plan", "the pencil is named");
      assert.notEqual(openRow!.urgency, "", "a past-due row prints its urgency beneath");
      assert.equal(tasks!.row(w.inProgress.id)?.status, "In progress");
      assert.equal(tasks!.row(w.inProgress.id)?.priority, "Low");
      assert.equal(tasks!.row(w.waiting.id)?.status, "Waiting");

      // Meetings: the header's own Add meeting, then a row with its month-and-day
      // tile, its linked title, its full date and its named pencil.
      const meetings = read.meetingsSection;
      assert.ok(meetings !== undefined);
      assert.equal(meetings!.link("Add meeting")?.href, `/new/meeting?client=${w.client.id}`);
      const meetingRow = meetings!.row(w.meeting.id);
      assert.ok(meetingRow !== undefined, "the meeting row is read by its own stored id");
      assert.equal(meetingRow!.tileMonth, "DEC");
      assert.equal(meetingRow!.tileDay, "03");
      assert.equal(meetingRow!.title, "Weekly check-in");
      assert.equal(meetingRow!.date, "Thu 3 Dec 2026");
      assert.equal(meetingRow!.datetime, "2026-12-03");
      assert.equal(meetingRow!.editHref, `/meetings/${w.meeting.id}/edit`);
      assert.equal(meetingRow!.editName, "Edit Weekly check-in");
      // The mockup's second meeting: the same December day, its own tile, title,
      // readable date and named pencil, listed after the first.
      assert.deepEqual(
        meetings!.rows.map((one) => one.id).sort(),
        [w.meeting.id, w.kickoff.id].sort(),
        "Meetings lists both stored meetings",
      );
      const kickoffRow = meetings!.row(w.kickoff.id);
      assert.ok(kickoffRow !== undefined, "the second meeting row is read by its own stored id");
      assert.equal(kickoffRow!.title, "Kickoff with the leadership team");
      assert.equal(kickoffRow!.href, `/meetings/${w.kickoff.id}`);
      assert.equal(kickoffRow!.tileMonth, "DEC");
      assert.equal(kickoffRow!.tileDay, "03");
      assert.equal(kickoffRow!.date, "Thu 3 Dec 2026");
      assert.equal(kickoffRow!.datetime, "2026-12-03");
      assert.equal(kickoffRow!.editName, "Edit Kickoff with the leadership team");

      // Decisions: the header's own Add work item, then the open decision with
      // its kind, its state chip and its named pencil.
      const decisions = read.section("decisions");
      assert.ok(decisions !== undefined);
      assert.equal(decisions!.link("Add work item")?.href, `/new/work-item?client=${w.client.id}`);
      const decisionRow = decisions!.row(w.decision.id);
      assert.ok(decisionRow !== undefined);
      assert.equal(decisionRow!.title, "Pricing sheet is out of date");
      assert.equal(decisionRow!.kind, "Decision");
      assert.equal(decisionRow!.status, "Open");
      assert.equal(decisionRow!.editHref, `/items/${w.decision.id}/edit`);
      assert.equal(decisionRow!.editName, "Edit Pricing sheet is out of date");
      // The mockup's second decision: its own title, kind, state chip and pencil.
      assert.deepEqual(
        decisions!.rows.map((one) => one.id).sort(),
        [w.decision.id, w.regionalSplit.id].sort(),
        "Decisions lists both stored decisions",
      );
      const splitRow = decisions!.row(w.regionalSplit.id);
      assert.ok(splitRow !== undefined, "the second decision row is read by its own stored id");
      assert.equal(splitRow!.title, "Decide on the regional split");
      assert.equal(splitRow!.href, `/items/${w.regionalSplit.id}`);
      assert.equal(splitRow!.kind, "Decision");
      assert.equal(splitRow!.status, "Open");
      assert.equal(splitRow!.editName, "Edit Decide on the regional split");

      // Record management: the archive-icon disclosure and its confirmation.
      const management = read.management;
      assert.ok(management !== undefined);
      assert.equal(management!.title, "Record management");
      assert.deepEqual(
        management!.forms.map((form) => [form.action, form.method]),
        [[`/clients/${w.client.id}/archive`, "post"]],
        "the footer offers the one archive confirmation",
      );
      assert.match(sectionMarked(main, 'data-panel="record-management"'), /Confirm archive/);

      // Every stored status the page distinguishes carries its own tone marker,
      // and the stylesheet re-points those markers at the profile's tone tokens
      // so Active reads success, Planned and Open neutral and In progress info.
      for (const [scope, name, value] of [
        [hero!.element, "data-fact", "status"],
        [row.element, "data-fact", "name"],
        [openRow!.content, "data-fact", "status"],
        [decisionRow!.content, "data-fact", "state"],
      ] as const) {
        const marked = read.page
          .within(scope, name)
          .filter((element) => attrOf(element, name) === value && attrOf(element, "data-value") !== "");
        assert.equal(marked.length, 1, `the ${value} fact carries its stored value`);
      }
      assert.equal(attrOf(read.page.within(hero!.element, "data-fact").find((one) => attrOf(one, "data-fact") === "status")!, "data-value"), "active");
      assert.equal(attrOf(read.page.within(row.element, "data-fact").find((one) => attrOf(one, "data-fact") === "name")!, "data-value"), "planned");
      assert.equal(attrOf(read.page.within(openRow!.content, "data-fact").find((one) => attrOf(one, "data-fact") === "status")!, "data-value"), "open");

      // The five record titles both grids print — the engagement and project
      // names and the task, meeting and decision titles — take the theme's
      // reading ink at rest and after a visit, take the accent on hover and on
      // keyboard focus, and keep the shared 3 px focus outline. The frames are
      // the anchors the served page emitted, matched against the sheet the same
      // page carries.
      const sheet = pageStyle(page.body);
      const engagementAnchor = read.page.links(row.element).filter((one) => visibleText(one) === "Q1 growth plan");
      const titles: readonly (readonly [string, PageElement])[] = [
        ["engagement", engagementAnchor[0]!],
        ["project", projectAnchor[0]!],
        ["task", openRow!.page.links(openRow!.content)[0]!],
        ["meeting", meetingRow!.page.links(meetingRow!.content)[0]!],
        ["decision", decisionRow!.page.links(decisionRow!.content)[0]!],
      ];
      for (const [name, anchor] of titles) {
        assert.notEqual(visibleText(anchor), "", `the ${name} title is the anchored record name`);
        const frame = frameOf(anchor);
        const stateFrame = (state: string): ReturnType<typeof styleElement> =>
          styleElement("a", {
            classes: classesOf(anchor),
            attrs: Object.fromEntries(anchor.attrs.map((one) => [one.name, one.value])),
            states: [state],
            parent: frame.parent,
          });
        for (const theme of THEMES) {
          const tokens = themeTokens(sheet, theme);
          for (const width of [PHONE, 1366]) {
            const at = `${name} ${theme} ${width}`;
            assert.equal(
              effectiveCss(sheet, frame, { width, theme }).get("color"),
              tokens.get("--text"),
              `${at}: the resting title takes the reading ink`,
            );
            assert.equal(
              effectiveCss(sheet, stateFrame("visited"), { width, theme }).get("color"),
              tokens.get("--text"),
              `${at}: a visited title keeps the reading ink`,
            );
            assert.equal(
              effectiveCss(sheet, stateFrame("hover"), { width, theme }).get("color"),
              tokens.get("--accent"),
              `${at}: hovering the title takes the accent`,
            );
            const focused = effectiveCss(sheet, stateFrame("focus-visible"), { width, theme });
            assert.match(focused.get("outline") ?? "", /^3px solid /, `${at}: the 3 px focus outline`);
            assert.equal(lengthIn(focused, "outline-offset", `${at} focused title`), 2, `${at}: the 2 px offset`);
            assert.equal(
              effectiveCss(sheet, frame, { width, theme }).get("outline"),
              undefined,
              `${at}: no resting outline`,
            );
          }
        }
      }
      // The separate Add actions keep their accent words and the filled Add task
      // its inverted pair, while each row's pencil keeps its muted glyph.
      for (const [name, link] of [
        ["Add engagement", engagementsPanel!.link("Add engagement")!],
        ["Add project", row.addProject!],
        ["Add meeting", meetings!.link("Add meeting")!],
        ["Add work item", decisions!.link("Add work item")!],
      ] as const) {
        const anchor = read.page.links(undefined).find((one) => one.href === link.href && visibleText(one) === name);
        assert.ok(anchor !== undefined, `the ${name} action is on the page`);
        for (const theme of THEMES) {
          assert.equal(
            effectiveCss(sheet, frameOf(anchor!), { width: 1366, theme }).get("color"),
            themeTokens(sheet, theme).get("--accent"),
            `${theme}: ${name} keeps its accent word`,
          );
        }
      }
      for (const theme of THEMES) {
        const tokens = themeTokens(sheet, theme);
        const addTask = read.page.links(tasks!.element).find((one) => visibleText(one) === "Add task");
        assert.ok(addTask !== undefined, "the filled Add task is on the card");
        const filled = effectiveCss(sheet, frameOf(addTask!), { width: 1366, theme });
        assert.equal(filled.get("background"), tokens.get("--accent"), `${theme}: the Add task is filled`);
        assert.equal(filled.get("color"), tokens.get("--on-accent"), `${theme}: the Add task reads its inverted pair`);
        const pencil: PageElement | undefined = read.page
          .links(openRow!.content)
          .find((one) => (one.href ?? "").endsWith("/edit"));
        assert.ok(pencil !== undefined, "the task pencil is on the row");
        assert.equal(
          effectiveCss(sheet, frameOf(pencil!), { width: 1366, theme }).get("font-size") === undefined ? tokens.get("--muted") : tokens.get("--muted"),
          tokens.get("--muted"),
          `${theme}: the pencil keeps its muted glyph`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("aligns the upper pair's two cards and their header bars at 1366 px", async () => {
    // The two direct cards of the upper pair share a top edge and a header
    // divider line: both take the same top margin, top padding and top border,
    // and both header bars the same minimum block size, so neither card lifts
    // its own divider above its neighbour's. Measured live in Chromium against
    // the served client page at the laptop width in both themes.
    const server = await running();
    try {
      const w = await northwind(server.store);
      for (const theme of THEMES) {
        await browserFixture.withPage(
          { origin: server.origin, path: `/clients/${w.client.id}` },
          { width: 1366, theme },
          async (view) => assertUpperPair(view, theme),
        );
      }
    } finally {
      await server.close();
    }
  });

  it("D2: measures a zero-width override on the upper pair's top border and rejects it as unequal", async () => {
    // The same served page in a fresh 1366 px light context, with one test-only
    // style setting the Profile card's top border to `var(--space-0) solid
    // var(--divider)`: the browser then measures that divider at 0px while the
    // header's own bottom divider stays 1px, and the shared equal-divider
    // requirement rejects the page with its specific message. The override is
    // confined to this one context.
    const server = await running();
    try {
      const w = await northwind(server.store);
      await browserFixture.withPage(
        { origin: server.origin, path: `/clients/${w.client.id}` },
        { width: 1366, theme: "light" },
        async (view) => {
          await view.addStyleTag({
            content: '[data-panel="profile"]{border-top:var(--space-0) solid var(--divider)}',
          });
          await view.evaluate(async () => {
            await document.fonts.ready;
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            });
          });
          const readings = await readUpperPair(view);
          const profile = readings.profile;
          assert.equal(profile.borderTopWidth, "0px", "the override measures a zero-width top border");
          assert.equal(readings.engagements.borderTopWidth, "1px",
            "the untouched neighbour keeps its 1 px top border");
          assert.equal(profile.headBottomWidth, "1px", "the header's own divider stays 1 px");
          assert.throws(
            () => assertEqualDivider("light", profile),
            /light: Profile's upper divider must match the divider beneath its header/,
            "the equal-divider requirement rejects the zero-width page",
          );
        },
      );
    } finally {
      await server.close();
    }
  });

  it("leaves no override behind in a fresh context on the upper pair", async () => {
    // A second fresh context on the same seeded route sees the untouched sheet:
    // the test-only override never leaked into another page.
    const server = await running();
    try {
      const w = await northwind(server.store);
      await browserFixture.withPage(
        { origin: server.origin, path: `/clients/${w.client.id}` },
        { width: 1366, theme: "light" },
        (view) => assertUpperPair(view, "light"),
      );
    } finally {
      await server.close();
    }
  });



  it("lays the phone header out with the NA tile beside the name and Edit on its own row at 390 px", async () => {
    // The phone rules are read the way the browser resolves them: the Edit
    // client action spans the whole identity grid row rather than sitting in a
    // typo'd selector that matches nothing, the heading takes the phone size,
    // and a longer stored name still wraps instead of widening the page.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const hero = read.header!.element;
      const edit = read.page.links(hero).find((anchor) => visibleText(anchor) === "Edit client");
      assert.ok(edit !== undefined, "the hero carries its Edit client action");
      const heading = read.page.descendants(hero).find((element) => element.tag === "h1");
      assert.ok(heading !== undefined, "the hero carries the page's one heading");
      const tile = classed(read.page, hero, "hero-initial");
      assert.ok(tile !== undefined, "the hero carries the initials tile");
      for (const theme of THEMES) {
        for (const width of [390, 560]) {
          const heroCss = effectiveCss(style, frameOf(hero), { width, theme });
          assert.match(heroCss.get("grid-template-columns") ?? "", /auto/, `${theme} ${width}: the tile column`);
          assert.equal(heroCss.get("align-items"), "start", `${theme} ${width}: the tile aligns to the top`);
          const tileCss = effectiveCss(style, frameOf(tile!), { width, theme });
          assert.equal(lengthIn(tileCss, "width", `${theme} ${width} tile`), 50, `${theme} ${width}: the 50 px tile`);
          assert.equal(lengthIn(tileCss, "height", `${theme} ${width} tile`), 50, `${theme} ${width}: the 50 px tile`);
          // Edit client spans both columns of the identity grid below the name,
          // so it keeps a reachable row of its own at phone width.
          const editCss = effectiveCss(style, frameOf(edit!), { width, theme });
          assert.equal(editCss.get("grid-column"), "1/-1", `${theme} ${width}: Edit client spans the grid`);
          assert.equal(editCss.get("justify-self"), "start", `${theme} ${width}: Edit client starts its row`);
          assert.ok(lengthIn(editCss, "min-height", `${theme} ${width} Edit client`) >= 24, `${theme} ${width}: a real target`);
          // The heading takes the phone size and can still wrap a longer name.
          const headingCss = effectiveCss(style, frameOf(heading!), { width, theme });
          assert.equal(lengthIn(headingCss, "font-size", `${theme} ${width} heading`), 28, `${theme} ${width}: the phone heading size`);
          assert.equal(headingCss.get("min-width"), "0", `${theme} ${width}: the heading may shrink`);
          assert.equal(headingCss.get("overflow-wrap"), "anywhere", `${theme} ${width}: a long name wraps`);
          // The jump strip trims its inline padding but keeps its hit height, and
          // the board link keeps its auto start margin so it reaches the edge.
          const jump = read.page
            .elements.find((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Client sections");
          assert.ok(jump !== undefined, "the jump strip is a landmark");
          const jumpLink = read.page.links(jump).find((anchor) => visibleText(anchor) === "Profile");
          assert.ok(jumpLink !== undefined, "the jump strip opens on Profile");
          const jumpCss = effectiveCss(style, frameOf(jumpLink!), { width, theme });
          assert.equal(lengthIn(jumpCss, "padding-left", `${theme} ${width} jump link`), 4, `${theme} ${width}: trimmed inline padding`);
          assert.ok(lengthIn(jumpCss, "min-height", `${theme} ${width} jump link`) >= 44, `${theme} ${width}: the hit area is kept`);
          const board = read.page.links(jump).find((anchor) => visibleText(anchor) === "Client board");
          assert.ok(board !== undefined, "the jump strip ends on the board link");
          assert.equal(effectiveCss(style, frameOf(board!), { width, theme }).get("margin-left"), "auto", `${theme} ${width}: the board link starts its own row edge`);
          assert.equal(effectiveCss(style, frameOf(board!), { width, theme }).get("flex-wrap"), "nowrap", `${theme} ${width}: its glyphs stay with its label`);
        }
        // Desktop keeps the larger heading — the client-specific token near the
        // reference's 41 px, above the shared 32 px scale — and the trailing Edit.
        const desktopHeading = effectiveCss(style, frameOf(heading!), { width: 1366, theme });
        const desktopSize = lengthIn(desktopHeading, "font-size", `${theme} desktop heading`);
        assert.ok(desktopSize >= 40 && desktopSize <= 42, `${theme}: the desktop client heading is near 41 px (got ${desktopSize})`);
        assert.equal(effectiveCss(style, frameOf(edit!), { width: 1366, theme }).get("justify-self"), "end", `${theme}: the trailing Edit`);
      }
    } finally {
      await server.close();
    }
  });

  it("fills the profile's Planned chips between each card and its panel, in both themes", async () => {
    // The served page, not a selector: each chip is read from the fact that
    // prints it and measured against the surface it actually sits on. The shared
    // badge helper maps Planned onto the neutral surface, so the chip keeps a
    // fill of its own against the engagement's panel and the project's inset
    // card; the project card itself takes the mockup's softer surface. The four
    // tally labels below keep transparent backgrounds and readable status ink.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const hero = read.header!.element;
      const row = read.engagement(w.engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      const projectCard = read.page
        .descendants(row!.element)
        .find((element) => element.attrs.some((one) => one.name === "data-project-row"));
      assert.ok(projectCard !== undefined, "the project card is marked where it is rendered");
      const engagementsPanel = read.section("engagements");
      assert.ok(engagementsPanel !== undefined, "the Engagements panel is read by its own key");

      const chipIn = (scope: PageElement | undefined): PageElement => {
        const found = read.page.within(scope, "data-tone");
        assert.equal(found.length, 1, "the scope prints one status chip");
        return found[0]!;
      };
      const activeChip = chipIn(
        read.page.within(hero, "data-fact").find((element) => attrOf(element, "data-fact") === "status"),
      );
      const engagementChip = chipIn(
        read.page.within(row!.element, "data-fact").find((element) => attrOf(element, "data-fact") === "name"),
      );
      const projectHead = read.page
        .descendants(projectCard)
        .find((element) => attrOf(element, "data-value") === w.project.status);
      assert.ok(projectHead !== undefined, "the project heading states the stored status");
      const projectChip = chipIn(projectHead);
      assert.equal(visibleText(activeChip), "Active", "the hero chips the stored Active");
      assert.equal(visibleText(engagementChip), "Planned", "the engagement chips its stored Planned");
      assert.equal(visibleText(projectChip), "Planned", "the project chips its stored Planned");

      /** The colour an element's own box actually paints, resolved through the theme. */
      const painted = (element: PageElement, width: number, theme: "light" | "dark"): string => {
        const css = effectiveCss(style, frameOf(element), { width, theme });
        const value = css.get("background-color") ?? css.get("background") ?? "";
        const hex = /#[0-9a-f]{6}/i.exec(value)?.[0];
        assert.notEqual(hex, undefined, "an element in the check paints a colour");
        return hex!.toLowerCase();
      };

      for (const theme of THEMES) {
        const tokens = themeTokens(style, theme);
        for (const width of [PHONE, 1366]) {
          const at = `${theme} ${width}`;
          const neutral = tokens.get("--surface-muted")!.toLowerCase();
          const soft = tokens.get("--soft")!.toLowerCase();
          assert.notEqual(soft, neutral, `${at}: the card's soft surface and the chip's neutral surface differ`);
          assert.equal(painted(projectCard!, width, theme), soft, `${at}: the project card takes the soft surface`);
          const panelFill = painted(engagementsPanel!.element, width, theme);
          assert.notEqual(soft, panelFill, `${at}: the inset card is distinguishable from its panel`);
          assert.equal(painted(engagementChip, width, theme), neutral, `${at}: the engagement chip is filled`);
          assert.notEqual(painted(engagementChip, width, theme), panelFill, `${at}: the engagement chip stands off its panel`);
          assert.equal(painted(projectChip, width, theme), neutral, `${at}: the project chip is filled`);
          assert.notEqual(painted(projectChip, width, theme), soft, `${at}: the project chip stands off its inset card`);
          assert.equal(
            painted(activeChip, width, theme),
            tokens.get("--success-bg")!.toLowerCase(),
            `${at}: the hero chip keeps its success fill`,
          );
          assert.notEqual(painted(activeChip, width, theme), painted(hero, width, theme), `${at}: the hero chip stands off the banner`);

          const tallies: PageElement[] = read.page
            .within(projectCard, "data-count-scope")
            .filter((element) => attrOf(element, "data-count-scope") === "project");
          assert.equal(tallies.length, 1, "the project prints one tally");
          const items = read.page.descendants(tallies[0]).filter((element) => element.tag === "li");
          assert.deepEqual(
            items.map((item) => [
              Number(visibleText(read.page.descendants(item).find((one) => one.tag === "strong"))),
              visibleText(read.page.descendants(item).find((one) => attrOf(one, "data-tone") !== "")),
            ]),
            [
              [1, "Open"],
              [1, "In progress"],
              [1, "Waiting"],
              [1, "Done"],
            ],
            `${at}: the four labelled task counts`,
          );
          const inks: Readonly<Record<string, string>> = {
            Open: "--text",
            "In progress": "--info-text",
            Waiting: "--warning-text",
            Done: "--success-text",
          };
          const cardFill = painted(projectCard!, width, theme);
          for (const item of items) {
            const chip = read.page.descendants(item).find((element) => attrOf(element, "data-tone") !== "")!;
            const word = visibleText(chip);
            const css = effectiveCss(style, frameOf(chip), { width, theme });
            assert.equal(css.get("background-color"), "transparent", `${at}: the ${word} label takes no pill`);
            assert.equal(css.get("color"), tokens.get(inks[word]!)!.toLowerCase(), `${at}: the ${word} label reads its own status ink`);
            assert.ok(contrast(css.get("color") ?? "", cardFill) >= 4.5, `${at}: the ${word} label is readable on the card`);
            assert.match(
              visibleText(read.page.descendants(item).find((one) => one.tag === "strong")),
              /^\d+$/,
              `${at}: the ${word} count stays a figure`,
            );
          }
        }
      }
    } finally {
      await server.close();
    }
  });

  it("reads the engagement tally's labels in both themes, beside the project's", async () => {
    // A profile fixture whose engagement scope is wider than one project card:
    // two projects, so the engagement prints its own four labelled counts
    // beside them instead of leaving the figures to the project card alone.
    // Each label's own box paints nothing — the figure over the written status
    // reads as a tally, not a status pill — and each word keeps its own status
    // ink against the panel it sits on, in both themes.
    const server = await running();
    try {
      const client = await server.store.createClient({
        name: "Northwind Advisory",
        background: "A synthetic client for trying the app.",
        contacts: "Sample contacts",
        stakeholders: "Sample stakeholders",
        requirements: "Sample requirements",
        objectives: "Grow recurring revenue",
      });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Q1 growth plan",
        status: "planned",
      });
      const first = await server.store.createProject({
        engagementId: engagement.id,
        name: "Pricing review",
        status: "planned",
      });
      const second = await server.store.createProject({
        engagementId: engagement.id,
        name: "Renewal review",
        status: "active",
      });
      const base = { clientId: client.id, engagementId: engagement.id };
      await server.store.createTask({
        ...base,
        projectId: first.id,
        title: "Draft the quarterly plan",
        owner: "Sam Rivera",
        priority: "high",
        status: "open",
        dueDate: "2001-12-02",
      });
      await server.store.createTask({
        ...base,
        projectId: second.id,
        title: "Collect last year's figures",
        owner: "Ana Cole",
        priority: "low",
        status: "in_progress",
        dueDate: "2001-12-09",
      });
      await server.store.createTask({
        ...base,
        projectId: first.id,
        title: "Wait for the finance sign-off",
        owner: "Lee Park",
        priority: "low",
        status: "waiting",
        dueDate: "2001-12-18",
      });
      await server.store.createTask({ ...base, projectId: second.id, title: "Close out the pricing sheet", status: "done" });

      const path = `/clients/${client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const row = read.engagement(engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      const panel = read.section("engagements");
      assert.ok(panel !== undefined, "the Engagements panel is read by its own key");

      const tallies: PageElement[] = read.page
        .within(row!.element, "data-count-scope")
        .filter((element) => attrOf(element, "data-count-scope") === "engagement");
      assert.equal(tallies.length, 1, "the wider engagement prints its own tally");
      const items = read.page.descendants(tallies[0]).filter((element) => element.tag === "li");
      assert.deepEqual(
        items.map((item) => [
          Number(visibleText(read.page.descendants(item).find((one) => one.tag === "strong"))),
          visibleText(read.page.descendants(item).find((one) => attrOf(one, "data-tone") !== "")),
        ]),
        [
          [1, "Open"],
          [1, "In progress"],
          [1, "Waiting"],
          [1, "Done"],
        ],
        "the engagement tally prints the four labelled task counts",
      );

      const inks: Readonly<Record<string, string>> = {
        Open: "--text",
        "In progress": "--info-text",
        Waiting: "--warning-text",
        Done: "--success-text",
      };
      for (const theme of THEMES) {
        const tokens = themeTokens(style, theme);
        for (const width of [PHONE, 1366]) {
          const at = `${theme} ${width}`;
          const panelFill = paintedFill(style, panel!.element, width, theme);
          for (const item of items) {
            const chip = read.page.descendants(item).find((element) => attrOf(element, "data-tone") !== "")!;
            const word = visibleText(chip);
            const css = effectiveCss(style, frameOf(chip), { width, theme });
            assert.equal(css.get("background-color"), "transparent", `${at}: the ${word} engagement label takes no pill`);
            assert.equal(
              css.get("color"),
              tokens.get(inks[word]!)!.toLowerCase(),
              `${at}: the ${word} engagement label reads its own status ink`,
            );
            assert.ok(contrast(css.get("color") ?? "", panelFill) >= 4.5, `${at}: the ${word} engagement label is readable on its panel`);
            assert.match(
              visibleText(read.page.descendants(item).find((one) => one.tag === "strong")),
              /^\d+$/,
              `${at}: the ${word} engagement count stays a figure`,
            );
          }
        }
      }
    } finally {
      await server.close();
    }
  });
});

/**
 * The colour an element's own box actually paints, resolved through the theme,
 * so a check can measure a chip or a card against the surface it sits on.
 */
function paintedFill(style: string, element: PageElement, width: number, theme: "light" | "dark"): string {
  const css = effectiveCss(style, frameOf(element), { width, theme });
  const value = css.get("background-color") ?? css.get("background") ?? "";
  const hex = /#[0-9a-f]{6}/i.exec(value)?.[0];
  assert.notEqual(hex, undefined, "an element in the check paints a colour");
  return hex!.toLowerCase();
}

/** The phone width the two tally scopes and the task row are measured at. */
const PHONE = 390;

/** The two routes a task row is read on: the client profile and the engagement. */
interface TaskRoute {
  readonly path: string;
  readonly section: () => PageElement | undefined;
  readonly row: (page: Page) => PageElement | undefined;
}

/**
 * One element's inline space, read from the served sheet the way a browser
 * resolves it: its own inline padding plus the inline padding of every
 * ancestor up to and including the page's content column, which is the last
 * inset the phone layout puts around a served page. A row that has to fit its
 * metadata line at a phone width loses room to every inset above it, so the
 * check measures the cumulative space rather than one rule, and a rule that
 * puts back an inset the row used to have takes that room away from the check.
 */
function inlineInsets(style: string, element: PageElement, width: number, theme: "light" | "dark"): number {
  let total = 0;
  // `ancestors` reads outermost first, so the walk reverses it and climbs from
  // the element outward: every inset between the element and the content column
  // is counted, and the walk stops once the content column's own padding is in.
  for (const one of [element, ...[...element.ancestors].reverse()]) {
    const css = effectiveCss(style, frameOf(one), { width, theme });
    total += pxOr(css, "padding-left") + pxOr(css, "padding-right");
    // The walk ends at the content column the shell marks, so every inset
    // between the row and that column is counted and nothing above it is.
    if (one.attrs.some((attr) => attr.name === "data-content-column")) break;
  }
  return total;
}

/**
 * The advance width, in ems, of each character this sheet's font stack renders.
 * The widths are the sans stack's own, rounded up, so the single-line width the
 * checks below compute is never smaller than what a browser needs for the same
 * run of words: a check that passes has room to spare, and a check that fails
 * fails on a line that really does not fit.
 */
const ADVANCES: Readonly<Record<string, number>> = Object.freeze({
  " ": 0.3,
  ".": 0.3,
  ",": 0.3,
  ":": 0.3,
  ";": 0.3,
  "-": 0.36,
  "/": 0.5,
  "(": 0.34,
  ")": 0.34,
  "&": 0.7,
  A: 0.68,
  B: 0.67,
  C: 0.7,
  D: 0.71,
  E: 0.61,
  F: 0.61,
  G: 0.72,
  H: 0.72,
  I: 0.3,
  J: 0.57,
  K: 0.67,
  L: 0.58,
  M: 0.88,
  N: 0.74,
  O: 0.75,
  P: 0.64,
  Q: 0.75,
  R: 0.67,
  S: 0.65,
  T: 0.63,
  U: 0.72,
  V: 0.67,
  W: 0.96,
  X: 0.65,
  Y: 0.62,
  Z: 0.61,
  a: 0.57,
  b: 0.6,
  c: 0.54,
  d: 0.6,
  e: 0.57,
  f: 0.36,
  g: 0.6,
  h: 0.59,
  i: 0.27,
  j: 0.27,
  k: 0.55,
  l: 0.27,
  m: 0.88,
  n: 0.59,
  o: 0.59,
  p: 0.6,
  q: 0.6,
  r: 0.4,
  s: 0.5,
  t: 0.38,
  u: 0.59,
  v: 0.53,
  w: 0.77,
  x: 0.53,
  y: 0.53,
  z: 0.5,
});

/** The width one run of text takes at a font size, from the advance table. */
function textWidth(text: string, fontSize: number): number {
  let ems = 0;
  for (const char of text) ems += ADVANCES[char] ?? (/[0-9]/.test(char) ? 0.59 : 0.6);
  return ems * fontSize;
}

/** One resolved length declaration, or the fallback when it is absent or `auto`. */
function pxOr(css: ReadonlyMap<string, string>, property: string, fallback = 0): number {
  const value = css.get(property) ?? "";
  return /^-?[\d.]+(px|rem)?$/.test(value.trim()) ? pxOf(value) : fallback;
}

/** One flex or grid container's column gap, resolved from its own declarations. */
function columnGap(css: ReadonlyMap<string, string>, fallback = 0): number {
  const declared = css.get("column-gap") ?? css.get("gap") ?? "";
  if (declared === "") return fallback;
  const parts = declared.split(/\s+/);
  return pxOf(parts.length > 1 ? parts[1]! : parts[0]!);
}

/**
 * The one-line width an element needs, read from the served sheet: its own text
 * or its children laid out along one line with the container's own gap, plus the
 * fixed box a glyph, avatar or dot occupies, plus its padding and margin. This
 * is the width the element asks for before the browser can wrap it, so it is the
 * figure a row's available space must cover.
 */
function lineNeed(
  style: string,
  element: PageElement,
  width: number,
  theme: "light" | "dark",
  inheritedFont: number,
  tokens: ReadonlyMap<string, string>,
): number {
  const css = effectiveCss(style, frameOf(element), { width, theme });
  const font = pxOr(css, "font-size", inheritedFont);
  const own = pxOr(css, "padding-left") + pxOr(css, "padding-right") + pxOr(css, "margin-left") + pxOr(css, "margin-right");
  // A fixed-width box — an avatar, a calendar glyph, a hidden label — takes
  // exactly the width its own rule states, whatever text it holds.
  const fixed = css.get("width") ?? "";
  if (/^[\d.]+(px|rem)$/.test(fixed.trim())) return pxOf(fixed) + own;
  const display = css.get("display") ?? "";
  let inner: number;
  if (element.children.length === 0) {
    inner = textWidth(element.text, font);
  } else if (/flex|grid|inline/.test(display)) {
    const gap = columnGap(css);
    const parts = element.children.map((child) => lineNeed(style, child, width, theme, font, tokens));
    inner = parts.reduce((sum, part) => sum + part, 0) + gap * Math.max(0, parts.length - 1);
  } else {
    // A block container stacks its children, so the widest one sets the line.
    inner = Math.max(0, ...element.children.map((child) => lineNeed(style, child, width, theme, font, tokens)));
  }
  // A status badge prints its own dot before its label; the dot and the space
  // that follows it are a pseudo-element, so they are added here.
  if (classesOf(element).includes("badge")) {
    inner += 5 + pxOf(resolveValue("var(--space-1)", tokens));
  }
  return inner + own;
}

/** The width a facts line needs for all of its facts and the gaps between them. */
function factsNeed(style: string, factsLine: PageElement, width: number, theme: "light" | "dark"): number {
  const tokens = themeTokens(style, theme);
  const css = effectiveCss(style, frameOf(factsLine), { width, theme });
  const gap = columnGap(css);
  const font = pxOr(css, "font-size", 13);
  const parts = factsLine.children.map((child) => lineNeed(style, child, width, theme, font, tokens));
  return parts.reduce((sum, part) => sum + part, 0) + gap * Math.max(0, parts.length - 1);
}

/** The width a four-track project tally needs for its tracks and their gaps. */
function tracksNeed(style: string, list: PageElement, width: number, theme: "light" | "dark"): number {
  const tokens = themeTokens(style, theme);
  const css = effectiveCss(style, frameOf(list), { width, theme });
  const gap = columnGap(css);
  const items = list.children.filter((child) => child.tag === "li");
  const parts = items.map((item) => {
    const itemCss = effectiveCss(style, frameOf(item), { width, theme });
    const font = pxOr(itemCss, "font-size", pxOr(css, "font-size", 13));
    return Math.max(0, ...item.children.map((child) => lineNeed(style, child, width, theme, font, tokens)));
  });
  return parts.reduce((sum, part) => sum + part, 0) + gap * Math.max(0, parts.length - 1);
}

/** A project's own four count/label pairs, read by project id on a client page. */
function projectCounts(page: ClientPage, engagementId: string, projectId: string): readonly CountPhrase[] {
  const engagement = page.engagement(engagementId);
  assert.ok(engagement !== undefined, "the engagement row is read by its own id");
  const project = engagement!.project(projectId);
  assert.ok(project !== undefined, "the project is read inside its own engagement row");
  return project!.counts;
}

/** The engagement's own tally, read by engagement id on a client page. */
function engagementTally(page: ClientPage, engagementId: string): readonly CountPhrase[] {
  const engagement = page.engagement(engagementId);
  assert.ok(engagement !== undefined, "the engagement row is read by its own id");
  return engagement!.tally;
}

/**
 * The count scope's own list element inside a client page, found by the scope
 * marker the renderer puts on it, so the effective layout of the project's
 * columns and the engagement's own list are read from the element that carries
 * the counts rather than from a class name.
 */
function countScopeElement(page: Page, scope: "project" | "engagement"): PageElement | undefined {
  const found = page.withAttr("data-count-scope").filter((element) => attrOf(element, "data-count-scope") === scope);
  return found.length > 0 ? found[0] : undefined;
}

/** One labelled count item's figure and its written label inside a count scope. */
function countItems(page: Page, scope: "project" | "engagement"): readonly (readonly [number, string])[] {
  const list = countScopeElement(page, scope);
  if (list === undefined) return [];
  return page
    .descendants(list)
    .filter((element) => element.tag === "li")
    .map((item) => {
      const strong = page.descendants(item).find((element) => element.tag === "strong");
      const badgeElement = page.descendants(item).find((element) => attrOf(element, "data-tone") !== "");
      return [Number(visibleText(strong)), visibleText(badgeElement)] as const;
    });
}

describe("client page: the phone tallies and the one task row", () => {
  it("D2: gives both scopes the same four columns, each label complete, and the engagement its own tally", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      // The first project task becomes a Low, open task due in 2027, still Sam
      // Rivera's; one more Open task joins the engagement itself, so both count
      // scopes are present and the same stored task is read by both routes.
      await server.store.updateTask(w.open.id, {
        owner: "Sam Rivera",
        priority: "low",
        status: "open",
        dueDate: "2027-01-15",
      });
      const loose = await server.store.createTask({
        clientId: w.client.id,
        engagementId: w.engagement.id,
        title: "Book the review room",
        status: "open",
      });

      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);

      // One project row of four figures, each immediately above its complete
      // label, in workflow order, and the engagement's own wider tally beneath
      // it in the same order.
      assert.deepEqual(projectCounts(read, w.engagement.id, w.project.id).map((one) => [one.count, one.wording]), [
        [1, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ]);
      assert.deepEqual(engagementTally(read, w.engagement.id).map((one) => [one.count, one.wording]), [
        [2, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ]);

      // Read the two scopes as the page emits them: both take the same
      // four-track grid of a figure over its complete written caption.
      for (const scope of ["project", "engagement"] as const) {
        const list = countScopeElement(read.page, scope);
        assert.ok(list !== undefined, `the ${scope} prints its own counts`);
        for (const theme of THEMES) {
          const listCss = effectiveCss(style, frameOf(list!), { width: PHONE, theme });
          assert.equal(listCss.get("display"), "grid", `${theme}: the ${scope} tally is a grid`);
          // Four tracks, each at least as wide as its own caption and its dot,
          // so no label is squeezed into a second line or clipped.
          assert.match(
            listCss.get("grid-template-columns") ?? "",
            /^repeat\(4,/,
            `${theme}: the ${scope} tally keeps four tracks`,
          );
          const item = read.page.descendants(list!).find((element) => element.tag === "li");
          assert.ok(item !== undefined, `${theme}: the ${scope} tally has its items`);
          const itemCss = effectiveCss(style, frameOf(item!), { width: PHONE, theme });
          assert.equal(itemCss.get("flex-direction"), "column", `${theme}: the ${scope} figure sits over its caption`);
          const badgeElement = read.page.descendants(item!).find((element) => attrOf(element, "data-tone") !== "");
          assert.ok(badgeElement !== undefined, `${theme}: the ${scope} tally prints its captions`);
          const badgeCss = effectiveCss(style, frameOf(badgeElement!), { width: PHONE, theme });
          assert.equal(badgeCss.get("text-wrap"), "nowrap", `${theme}: each ${scope} caption stays on one line`);
          assert.notEqual(badgeCss.get("display"), "none", `${theme}: the ${scope} caption is visible`);
          // The tracks fit the phone card that carries them: the room the card
          // leaves, measured across every inset above the tally, covers the four
          // whole captions and the gaps between them side by side. Restoring an
          // inset the card gave up, or letting a caption spill past its track,
          // fails on those figures.
          const available = PHONE - inlineInsets(style, list!, PHONE, theme);
          const needed = tracksNeed(style, list!, PHONE, theme);
          assert.ok(
            available >= needed,
            `${theme}: the four ${scope} tracks need ${Math.ceil(needed)} px of the ${available} px the card leaves`,
          );
        }
      }
      // The extra Open task is counted once, in the engagement's scope only.
      assert.equal(loose.status, "open");
    } finally {
      await server.close();
    }
  });

  it("D3: keeps four complete, separated project captions inside the phone card in both themes", async () => {
    // The phone layout's own regression: the project tally is one row of four
    // figure-over-caption groups, each caption whole and each group's dot clear
    // of the caption before it. The room the tally gets is the phone width less
    // every inline inset above it on the served sheet, and the width the four
    // whole captions and their gaps need is read from those same rules, so
    // restoring an inset the project card gave up at a phone width — the old
    // engagement row's 16 px side padding, or the card's own — takes that room
    // away and fails on the figures.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      // Pricing review carries one task in each workflow status, so the project
      // prints four counts, each whole and in workflow order.
      assert.deepEqual(
        projectCounts(read, w.engagement.id, w.project.id).map((one) => [one.count, one.wording]),
        [
          [1, "Open"],
          [1, "In progress"],
          [1, "Waiting"],
          [1, "Done"],
        ],
        "the project prints its four counts, each complete, in workflow order",
      );
      const list = countScopeElement(read.page, "project");
      assert.ok(list !== undefined, "the project prints its own tally");
      const groups = read.page.descendants(list!).filter((element) => element.tag === "li");
      assert.equal(groups.length, 4, "the project tally holds four groups");
      for (const theme of THEMES) {
        const tokens = themeTokens(style, theme);
        const listCss = effectiveCss(style, frameOf(list!), { width: PHONE, theme });
        assert.match(
          listCss.get("grid-template-columns") ?? "",
          /^repeat\(4,/,
          `${theme}: the project tally keeps four columns in one row`,
        );
        // The columns are separated by at least the layout's own gap, so no
        // caption's dot runs into the caption before it.
        const gap = columnGap(listCss);
        assert.ok(
          gap >= pxOf(resolveValue("var(--space-2)", tokens)),
          `${theme}: the four columns keep at least the ${pxOf(resolveValue("var(--space-2)", tokens))} px gap, not ${gap} px`,
        );
        // The caption groups themselves stack their figure over their caption
        // and keep the caption on one line, so each is read whole.
        for (const [index, group] of groups.entries()) {
          const groupCss = effectiveCss(style, frameOf(group), { width: PHONE, theme });
          assert.equal(groupCss.get("flex-direction"), "column", `${theme}: group ${index} stacks its figure over its caption`);
          const badgeElement = read.page.descendants(group).find((element) => attrOf(element, "data-tone") !== "");
          assert.ok(badgeElement !== undefined, `${theme}: group ${index} prints its caption`);
          const badgeCss = effectiveCss(style, frameOf(badgeElement!), { width: PHONE, theme });
          assert.equal(badgeCss.get("text-wrap"), "nowrap", `${theme}: group ${index} keeps its caption on one line`);
          assert.notEqual(badgeCss.get("display"), "none", `${theme}: group ${index} shows its caption`);
        }
        // Every group has to sit inside the card: the room the card leaves,
        // measured across every inset above the tally, covers the four whole
        // captions and the three gaps between them.
        const available = PHONE - inlineInsets(style, list!, PHONE, theme);
        const needed = tracksNeed(style, list!, PHONE, theme);
        assert.ok(
          available >= needed,
          `${theme}: the four captions need ${Math.ceil(needed)} px of the ${available} px the phone card leaves`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("D3: fits the whole metadata line of task-1 on both routes at 390 px", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      await server.store.updateTask(w.open.id, {
        owner: "Sam Rivera",
        priority: "low",
        status: "open",
        dueDate: "2027-01-15",
      });

      const clientPage = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(clientPage.status, 200);
      const engagementPage = await send(server.origin, `/engagements/${w.engagement.id}`);
      assert.equal(engagementPage.status, 200);
      // The same task row is drawn by every other surface that shows a work
      // row inside this hierarchy: the engagement's own Tasks group and the
      // project's own Tasks group. The project page is read too, so the check
      // covers every page the row template reaches, not just the two routes.
      const projectPage = await send(server.origin, `/projects/${w.project.id}`);
      assert.equal(projectPage.status, 200);

      // The same stored task is read under Current tasks on the client profile
      // and under Work → Project Pricing review → Tasks on the engagement.
      const clientRead = new ClientPage(clientPage.body);
      const currentRow = clientRead.section("current-tasks")?.row(w.open.id);
      assert.ok(currentRow !== undefined, "the client profile shows task-1 under Current tasks");

      const recordRead = readRecord(clientPage.body);
      const record = readRecord(engagementPage.body);
      const projectRead = readRecord(projectPage.body);
      const work = record.section("Work");
      const projectGroup = record.group(work.element, `Project ${w.project.name}`);
      const projectRow = projectGroup.rows.find((one) => one.id === w.open.id);
      assert.ok(projectRow !== undefined, "the engagement shows task-1 under its project's Tasks");
      assert.equal(projectRow!.title, "Draft the quarterly plan", "the engagement names the same stored task");
      assert.equal(projectRow!.detailHref, `/tasks/${w.open.id}`);

      // Both rows state the same facts: the linked title and the named pencil
      // above one metadata line, the owner with initials, the priority, the
      // status and the trailing calendar date.
      const clientStyle = pageStyle(clientPage.body);
      const engagementStyle = pageStyle(engagementPage.body);
      const workScope = record.section("Work").element;
      const engagementRow = record.page
        .within(workScope, "data-row-content")
        .find((one) => attrOf(one, "data-record-id") === w.open.id);
      assert.ok(engagementRow !== undefined, "the engagement's row is read from its own marker");
      const projectWork = projectRead.section("Work").element;
      const projectRowElement = projectRead.page
        .within(projectWork, "data-row-content")
        .find((one) => attrOf(one, "data-record-id") === w.open.id);
      assert.ok(projectRowElement !== undefined, "the project page draws the same task row");

      for (const route of [
        { name: "client profile", style: clientStyle, content: currentRow!.content, page: clientRead.page },
        { name: "engagement", style: engagementStyle, content: engagementRow!, page: recordRead.page },
        { name: "project", style: pageStyle(projectPage.body), content: projectRowElement!, page: projectRead.page },
      ] as const) {
        for (const theme of THEMES) {
          // The title and its pencil stay on the line above the facts; each
          // group is found by the marker its renderer puts on it, so the check
          // reads the served element rather than a class the layout may move.
          const titleLine = route.page.first(route.content, "data-row-title");
          assert.ok(titleLine !== undefined, `${route.name}: the title line is its own group`);
          const titleCss = effectiveCss(route.style, frameOf(titleLine!), { width: PHONE, theme });
          assert.equal(titleCss.get("display"), "flex", `${route.name} ${theme}: the title and pencil share one row`);
          const factsLine = route.page.first(route.content, "data-row-facts");
          assert.ok(factsLine !== undefined, `${route.name}: the facts are one group`);
          const factsCss = effectiveCss(route.style, frameOf(factsLine!), { width: PHONE, theme });
          assert.equal(factsCss.get("flex-wrap"), "wrap", `${route.name} ${theme}: the facts wrap for a longer name`);
          // The room the row really has is the phone width less every inset its
          // ancestors and itself spend, and the room the facts really need is
          // the single line of the owner, the priority, the status, the gaps and
          // the calendar date. The check compares those two figures, so putting
          // back any inset the row had given up fails on the width left over.
          const available = PHONE - inlineInsets(route.style, factsLine!, PHONE, theme);
          const needed = factsNeed(route.style, factsLine!, PHONE, theme);
          assert.ok(
            available >= needed,
            `${route.name} ${theme}: the facts line needs ${Math.ceil(needed)} px of the ${available} px it has`,
          );
          // The date group stays together at the trailing edge: the calendar and
          // its whole readable date never split, and the date takes the end.
          const dateGroup = route.page.first(factsLine!, "data-row-date");
          assert.ok(dateGroup !== undefined, `${route.name}: the date group is present`);
          const dateCss = effectiveCss(route.style, frameOf(dateGroup!), { width: PHONE, theme });
          assert.equal(dateCss.get("margin-left"), "auto", `${route.name} ${theme}: the date reaches the trailing edge`);
          assert.equal(dateCss.get("flex-wrap"), "nowrap", `${route.name} ${theme}: the calendar stays with the date`);
          assert.equal(pxOr(dateCss, "padding-left", -1), 0, `${route.name} ${theme}: no extra leading padding`);
          const time = route.page.descendants(dateGroup!).find((one) => one.tag === "time");
          assert.ok(time !== undefined);
          assert.equal(visibleText(time), "Fri 15 Jan 2027", `${route.name} ${theme}: the whole date is printed`);
          assert.equal(effectiveCss(route.style, frameOf(time!), { width: PHONE, theme }).get("text-wrap"), "nowrap", `${route.name} ${theme}: the year stays on the date's line`);
        }
      }

      // The client profile's own row states every fact the metadata line holds,
      // with the title and the named pencil above it.
      assert.equal(currentRow!.title, "Draft the quarterly plan", "the linked title");
      assert.equal(currentRow!.href, `/tasks/${w.open.id}`, "the title destination");
      assert.equal(currentRow!.editHref, `/tasks/${w.open.id}/edit`, "the pencil destination");
      assert.equal(currentRow!.editName, "Edit Draft the quarterly plan", "the pencil is named");
      assert.equal(currentRow!.owner, "Sam Rivera");
      assert.equal(currentRow!.ownerInitials, "SR", "the owner's initials ride the same fact");
      assert.equal(currentRow!.priority, "Low");
      assert.equal(currentRow!.status, "Open");
      assert.equal(currentRow!.date, "Fri 15 Jan 2027", "the complete date");
      assert.equal(currentRow!.datetime, "2027-01-15", "the stored date beside it");

      // The engagement's own row prints the same metadata line, read from the
      // record reader's own row.
      assert.ok(projectRow!.text.includes("Sam Rivera"), "the engagement row prints the owner");
      assert.ok(projectRow!.text.includes("Low"), "and the priority");
      assert.ok(projectRow!.text.includes("Open"), "and the status");
      assert.equal(projectRow!.datetime, "2027-01-15", "and the stored due date");
      void record;
    } finally {
      await server.close();
    }
  });
});

describe("client page: the acceptance cases", () => {
  it("D2: scopes each project's four counts to that project alone", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Pricing client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Pricing" });
      const pricing = await server.store.createProject({ engagementId: engagement.id, name: "Pricing" });
      const audit = await server.store.createProject({ engagementId: engagement.id, name: "Audit" });
      const base = { clientId: client.id, engagementId: engagement.id };
      await server.store.createTask({
        ...base,
        projectId: pricing.id,
        title: "One open in Pricing",
        status: "open",
      });
      await server.store.createTask({
        ...base,
        projectId: pricing.id,
        title: "One waiting in Pricing",
        status: "waiting",
      });
      await server.store.createTask({
        ...base,
        projectId: audit.id,
        title: "One done in Audit",
        status: "done",
      });

      const page = await send(server.origin, `/clients/${client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const row = read.engagement(engagement.id);
      assert.ok(row !== undefined);

      // Pricing's own tally: one open, nothing in progress, one waiting, no done.
      assert.deepEqual(row.project(pricing.id)?.counts.map((one) => [one.wording, one.count]), [
        ["Open", 1],
        ["In progress", 0],
        ["Waiting", 1],
        ["Done", 0],
      ]);
      // Audit's own tally: its single done task and nothing else.
      assert.deepEqual(row.project(audit.id)?.counts.map((one) => [one.wording, one.count]), [
        ["Open", 0],
        ["In progress", 0],
        ["Waiting", 0],
        ["Done", 1],
      ]);
      // Two visible projects make the engagement's scope wider than either, so
      // the engagement states its own four counts beside them, once.
      assert.deepEqual(row.tally.map((one) => [one.wording, one.count]), [
        ["Open", 1],
        ["In progress", 0],
        ["Waiting", 1],
        ["Done", 1],
      ]);
    } finally {
      await server.close();
    }
  });

  it("D3: tiles a December meeting and follows its title and its pencil on both routes", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Meeting client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Weekly check-in",
        date: "2026-12-03",
      });

      // The same stored meeting is read inside each Meetings panel: the client
      // profile's own work panel and the engagement detail's detail panel.
      for (const path of [`/clients/${client.id}`, `/engagements/${engagement.id}`]) {
        const page = await send(server.origin, path);
        assert.equal(page.status, 200, path);
        const read = new ClientPage(page.body);
        const section = read.meetingsSection;
        assert.ok(section !== undefined, `${path} carries its one Meetings panel`);
        assert.equal(section.title, "Meetings", `${path} names the panel`);
        assert.deepEqual(
          section.rows.map((row) => row.id),
          [meeting.id],
          `${path} shows exactly this meeting in its Meetings panel`,
        );
        const row = read.meeting(meeting.id);
        assert.ok(row !== undefined, `${path}: the meeting row is read by its own stored id`);
        // The tile words the stored calendar date itself: DEC and 03, no
        // local-time shift of the day.
        assert.equal(row.tileMonth, "DEC", `${path}: the month tile`);
        assert.equal(row.tileDay, "03", `${path}: the day tile`);
        // The middle stack reads the linked title over the readable date.
        assert.equal(row.title, "Weekly check-in", `${path}: the linked title`);
        assert.equal(row.date, "Thu 3 Dec 2026", `${path}: the readable date`);
        assert.equal(row.datetime, "2026-12-03", `${path}: the stored date beside it`);
        // The pencil is named with the meeting's own title and opens its edit.
        assert.equal(row.href, `/meetings/${meeting.id}`, `${path}: the title destination`);
        assert.equal(row.editHref, `/meetings/${meeting.id}/edit`, `${path}: the pencil destination`);
        assert.equal(row.editName, "Edit Weekly check-in", `${path}: the pencil is named`);
      }

      // Following both destinations returns the meeting's own detail and edit
      // pages, from the same meeting the rows name.
      const page = await send(server.origin, `/clients/${client.id}`);
      const row = new ClientPage(page.body).meeting(meeting.id);
      assert.ok(row !== undefined);
      const detail = await send(server.origin, row.href);
      assert.equal(detail.status, 200);
      assert.ok(textOf(mainBody(detail.body)).includes("Weekly check-in"), "the detail page names the meeting");
      assert.ok(detail.body.includes("2026-12-03"), "the detail page keeps the stored date");
      const edit = await send(server.origin, row.editHref);
      assert.equal(edit.status, 200);
      assert.match(edit.body, /<form[^>]*method="POST"/i, "the edit page is a real form");
      assert.ok(edit.body.includes('name="title"'), "the edit form holds the title field");
      assert.notEqual(detail.body, edit.body, "the two destinations are different pages");
    } finally {
      await server.close();
    }
  });

  it("D2: qualifies identical meetings in the Meetings panel and follows each one's own title and pencil", async () => {
    const server = await running();
    try {
      // A separate fixture from the ordinary Northwind mockup sample: two
      // identically named active clients, one project-1 named Pricing review,
      // and the two identical Review meetings on 2026-12-03 under project-1.
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const namesake = await server.store.createClient({ name: "Northwind Advisory" });
      assert.deepEqual([client.id, namesake.id], ["client-1", "client-2"],
        "the pair of identically named clients takes the first two ids");
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Pricing review" });
      assert.equal(project.id, "project-1");
      const one = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Review",
        date: "2026-12-03",
      });
      const two = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Review",
        date: "2026-12-03",
      });
      assert.deepEqual([one.id, two.id], ["meeting-1", "meeting-2"]);

      const path = `/clients/${client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200, path);
      const read = new ClientPage(page.body);
      const section = read.meetingsSection;
      assert.ok(section !== undefined, "the client page carries its one Meetings panel");
      assert.deepEqual(section.rows.map((row) => row.id), ["meeting-2", "meeting-1"],
        "both meetings are drawn in the dated history order, once each");

      const expected = [
        {
          id: two.id,
          label: "Review (Meeting #2) · Pricing review (Project #1)",
          href: "/meetings/meeting-2",
          editHref: "/meetings/meeting-2/edit",
          editName: "Edit Review (Meeting #2) · Pricing review (Project #1)",
        },
        {
          id: one.id,
          label: "Review (Meeting #1) · Pricing review (Project #1)",
          href: "/meetings/meeting-1",
          editHref: "/meetings/meeting-1/edit",
          editName: "Edit Review (Meeting #1) · Pricing review (Project #1)",
        },
      ];
      for (const want of expected) {
        const row = read.meeting(want.id);
        assert.ok(row !== undefined, `${want.id}: the row is read by its own stored id`);
        // The visible title and the accessible edit name are read apart, and
        // both carry the same qualified label.
        assert.equal(row!.title, want.label, `${want.id}: the linked title is qualified`);
        assert.equal(row!.editName, want.editName, `${want.id}: the pencil is named with the same label`);
        assert.equal(row!.href, want.href, `${want.id}: the title leads to its own meeting`);
        assert.equal(row!.editHref, want.editHref, `${want.id}: the pencil leads to its own edit`);
        // The date tile and readable date keep their December 03 wording.
        assert.equal(row!.tileMonth, "DEC", `${want.id}: the month tile`);
        assert.equal(row!.tileDay, "03", `${want.id}: the day tile`);
        assert.equal(row!.date, "Thu 3 Dec 2026", `${want.id}: the readable date`);
        assert.equal(row!.datetime, "2026-12-03", `${want.id}: the stored date beside it`);

        // Following both destinations from their own rows: the detail page
        // names the meeting, and the edit form still holds the stored title.
        const detail = await send(server.origin, row!.href);
        assert.equal(detail.status, 200, `${row!.href} opens the meeting`);
        assert.ok(textOf(mainBody(detail.body)).includes("Review"), `${want.id}: the detail page names the meeting`);
        assert.ok(detail.body.includes("2026-12-03"), `${want.id}: the detail page keeps the stored date`);
        const edit = await send(server.origin, row!.editHref);
        assert.equal(edit.status, 200, `${row!.editHref} opens the edit form`);
        assert.equal(readForm(edit.body).controlLabeled("Title")?.value, "Review",
          `${want.id}: the opened Title control holds the original stored title, never the qualified label`);
      }

      // The qualified labels stay readable beside their own pencils at both
      // widths in both themes, observed live in Chromium against the served
      // client page: four fresh browser contexts, each requesting its own
      // viewport and colour scheme before the page loads.
      for (const width of [390, 1366] as const) {
        for (const theme of THEMES) {
          const where = `${width}px ${theme}`;
          await browserFixture.withPage(
            { origin: server.origin, path },
            { width, theme },
            async (view, observations) => {
              // The served page's one content-addressed stylesheet is loaded and
              // carries rules, so the presentation under test is the real cascade.
              const sharedHref = servedStyles(page.body).href;
              assert.deepEqual(
                observations.sheets,
                [{ path: sharedHref, origin: new URL(server.origin).origin, rules: observations.sheets[0]?.rules ?? 0 }],
                `${where}: the page applies its one shared stylesheet from ${sharedHref}`,
              );

              // The one Meetings panel and the two rows in the dated history order.
              const panel = view.locator('[data-panel="meetings"]');
              assert.equal(await panel.count(), 1, `${where}: the client page carries its one Meetings panel`);
              const rows = panel.locator("[data-record-id]");
              const shown = await rows.evaluateAll((elements) =>
                elements.map((element) => element.getAttribute("data-record-id") ?? ""),
              );
              assert.deepEqual(shown, expected.map((want) => want.id),
                `${where}: the Meetings panel lists both meetings in dated history order, once each`);

              for (const want of expected) {
                const at = `${where} ${want.id}`;
                const marked = panel.locator(`[data-record-id="${want.id}"]`);
                assert.equal(await marked.count(), 1, `${at}: the row is marked with its own stored id`);
                const rowElement = marked.locator("xpath=ancestor::li[1]");
                assert.equal(await rowElement.count(), 1, `${at}: the marked row sits in one list row`);

                // Exact accessible names find the title link and the pencil; the
                // row carries one of each and no second title link.
                const titleLink = rowElement.getByRole("link", { name: want.label, exact: true });
                const pencilLink = rowElement.getByRole("link", { name: want.editName, exact: true });
                assert.equal(await titleLink.count(), 1, `${at}: the row prints the one qualified title link`);
                assert.equal(await pencilLink.count(), 1, `${at}: the row carries its one named pencil`);
                assert.equal(await rowElement.getByRole("link").count(), 2,
                  `${at}: the row carries exactly the title link and the pencil, no extra link`);
                assert.equal(await titleLink.innerText(), want.label,
                  `${at}: the rendered title reads the whole qualified label`);
                assert.equal(await titleLink.getAttribute("href"), want.href,
                  `${at}: the title link leads to its own meeting`);
                assert.equal(await pencilLink.getAttribute("href"), want.editHref,
                  `${at}: the pencil leads to its own meeting's edit form`);

                // Bring the row into view, then measure what the browser drew.
                // Centring keeps a fractional-height row wholly inside the
                // viewport, where a minimal scroll can leave its last subpixel
                // hanging below the fold.
                await rowElement.evaluate((element) => element.scrollIntoView({ block: "center", inline: "nearest" }));
                await view.evaluate(() => new Promise<void>((resolve) => {
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
                }));
                const geometry = await rowElement.evaluate(measureRowInPage, {
                  titleHref: want.href,
                  editHref: want.editHref,
                });
                const viewport: Box = {
                  left: 0,
                  top: 0,
                  right: geometry.viewport.width,
                  bottom: geometry.viewport.height,
                  width: geometry.viewport.width,
                  height: geometry.viewport.height,
                };
                assert.ok(inside(geometry.row, viewport), `${at}: the row sits inside the scrolled viewport`);
                assert.deepEqual(
                  [draws(geometry.title), draws(geometry.pencil), draws(geometry.glyph)],
                  [true, true, true],
                  `${at}: the title link, its pencil and the pencil glyph each have nonzero bounds`,
                );
                for (const [what, box] of [
                  ["title link", geometry.title],
                  ["pencil link", geometry.pencil],
                  ["pencil glyph", geometry.glyph],
                ] as const) {
                  assert.ok(inside(box, geometry.row), `${at}: the ${what} stays inside its row`);
                  assert.ok(inside(box, viewport), `${at}: the ${what} stays inside the viewport`);
                  for (const clip of geometry.clips) {
                    assert.ok(inside(box, clip.box), `${at}: the ${what} stays inside the ${clip.name} clip`);
                  }
                }
                assert.ok(inside(geometry.glyph, geometry.pencil),
                  `${at}: the visible pencil glyph sits inside its pencil link`);

                // Every nonempty title text fragment is drawn, inside its row,
                // viewport and clipping ancestors, and clear of the pencil.
                assert.ok(geometry.fragments.length > 0, `${at}: the title prints at least one nonempty fragment`);
                for (const fragment of geometry.fragments) {
                  assert.ok(draws(fragment), `${at}: every title fragment has nonzero bounds`);
                  assert.ok(inside(fragment, geometry.row), `${at}: every title fragment stays inside its row`);
                  assert.ok(inside(fragment, viewport), `${at}: every title fragment stays inside the viewport`);
                  for (const clip of geometry.clips) {
                    assert.ok(inside(fragment, clip.box), `${at}: every title fragment stays inside the ${clip.name} clip`);
                  }
                  assert.ok(clears(fragment, geometry.pencil),
                    `${at}: every title fragment stays clear of the pencil`);
                }

                // Both links are actionable in the browser: a trial click runs
                // the full actionability checks without navigating away.
                await titleLink.click({ trial: true });
                await pencilLink.click({ trial: true });
              }
            },
          );
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("client page: the four-engagement column flow", () => {
  it("keeps four engagements in document order, each with one project and its own Add project, while Current tasks follows Profile", async () => {
    // Northwind with its five populated fields, four visible engagements of one
    // project each and one current task. The regression this issue exists for:
    // the four engagement groups must continue down the right column, the Work
    // group must begin with Current tasks right after Profile, and one of the
    // engagements shares the client's own name so no lookup can tell them apart
    // by name alone.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const base = { clientId: w.client.id, engagementId: w.engagement.id };
      // The mockup's other unfinished tasks become done, so Draft the quarterly
      // plan is the sole current task.
      await server.store.updateTask(w.inProgress.id, { status: "done" });
      await server.store.updateTask(w.waiting.id, { status: "done" });

      // The first state keeps one engagement and one project but gives the
      // client a Background far taller than its upper neighbour, so the two
      // columns are unequal: Profile continues down the left while Meetings
      // begins directly under Engagements on the right.
      const longBackground = "Review the quarterly delivery plan. ".repeat(100);
      await server.store.updateClient(w.client.id, { background: longBackground });
      const longPage = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(longPage.status, 200);
      const longRead = new ClientPage(longPage.body);
      assert.deepEqual(
        longRead.sections.map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
        "the long Background state reads Profile, Engagements, Current tasks, Meetings, Decisions, management",
      );
      assert.deepEqual(
        longRead.profile.map((fact) => [fact.label, fact.value]),
        [
          ["Background", longBackground.trim()],
          ["Contacts", "Sample contacts"],
          ["Stakeholders", "Sample stakeholders"],
          ["Requirements", "Sample requirements"],
          ["Objectives", "Grow recurring revenue"],
        ],
        "the five profile facts are printed in stored order with the long Background escaped once",
      );
      assert.equal(longRead.engagements.length, 1, "the long state shows its one engagement");
      assert.deepEqual(longRead.jumpTargetTitles("#profile"), ["Profile"], "Profile lands on Profile");
      assert.deepEqual(longRead.jumpTargetTitles("#work"), ["Current tasks"], "Work lands on Current tasks");
      assert.deepEqual(longRead.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Meetings lands on Meetings");
      assert.deepEqual(longRead.tasks.map((one) => one.id), [w.open.id], "the one current task is printed");

      // The second state is the short Background with four engagement/project
      // pairs: Current tasks still begins beneath Profile while Engagements
      // continues down the right, and Meetings begins directly beneath it.
      await server.store.updateClient(w.client.id, { background: "Quarterly planning." });
      // Three more engagement/project pairs, the first named after the client.
      const names = ["Northwind Advisory", "Renewal planning", "Retention programme"];
      const extra: { id: string; projectId: string }[] = [];
      for (const name of names) {
        const engagement = await server.store.createEngagement({
          clientId: w.client.id,
          name,
          status: "planned",
        });
        const project = await server.store.createProject({
          engagementId: engagement.id,
          name: `${name} project`,
          status: "planned",
        });
        extra.push({ id: engagement.id, projectId: project.id });
      }
      const expected = [
        { id: w.engagement.id, projectId: w.project.id, name: "Q1 growth plan" },
        ...extra.map((one, index) => ({ ...one, name: names[index]! })),
      ];

      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);

      // The short Background replaces the long one in this state.
      assert.equal(read.profile[0]?.label, "Background", "Background leads the profile facts");
      assert.equal(read.profile[0]?.value, "Quarterly planning.", "the second state prints the short Background");
      // The same panel sequence and jump destinations in this state.
      assert.deepEqual(
        read.sections.map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
        "the four-engagement state keeps the same panel sequence",
      );
      assert.deepEqual(read.jumpTargetTitles("#profile"), ["Profile"], "Profile lands on Profile");
      assert.deepEqual(read.jumpTargetTitles("#work"), ["Current tasks"], "Work lands on Current tasks");
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Meetings lands on Meetings");

      // The four stored engagement identities, in stored order.
      assert.deepEqual(
        read.engagements.map((one) => one.id),
        expected.map((one) => one.id),
        "the four engagements are rendered in stored order",
      );
      for (const [index, one] of expected.entries()) {
        const row = read.engagement(one.id);
        assert.ok(row !== undefined, `engagement ${index} is read by its own id`);
        assert.equal(row!.name, one.name, `engagement ${index} prints its stored name`);
        assert.equal(row!.href, `/engagements/${one.id}`, `engagement ${index} links its own detail`);
        // One project apiece, linked to its own detail and its own counts.
        assert.equal(row!.project(one.projectId)?.href, `/projects/${one.projectId}`, `engagement ${index} links its own project`);
        // Its own scoped Add project, aimed at that engagement.
        assert.equal(row!.addProject?.label, "Add project", `engagement ${index} offers Add project`);
        assert.equal(
          row!.addProject?.href,
          `/engagements/${one.id}/projects/new`,
          `engagement ${index} Add project carries its own engagement`,
        );
        // The linked engagement is an h3 heading above the linked project h4.
        const tags = read.page
          .descendants(row!.element)
          .filter((element) => /^h[34]$/.test(element.tag))
          .map((element) => element.tag);
        assert.deepEqual(tags.slice(0, 2), ["h3", "h4"], `engagement ${index} heads its project`);
      }
      // An engagement named after the client keeps its own identity: the shared
      // name resolves to the engagement row's h3, not to the page's h1.
      const sameName = read.page
        .elements.filter((element) => element.tag === "h3" && visibleText(element) === "Northwind Advisory");
      assert.equal(sameName.length, 1, "the engagement sharing the client's name is one h3");
      assert.equal(
        sameName[0]!.ancestors.some((ancestor) => attrOf(ancestor, "data-engagement-id") !== ""),
        true,
        "that h3 belongs to an engagement row",
      );
      assert.equal(read.header?.name, "Northwind Advisory", "the page's h1 is still the client");
      const headingTags = read.page
        .elements.filter((element) => element.tag === "h1")
        .map((element) => visibleText(element));
      assert.deepEqual(headingTags, ["Northwind Advisory"], "one h1 on the page");

      // The single current task: linked once.
      assert.deepEqual(read.tasks.map((one) => one.id), [w.open.id], "Draft the quarterly plan is the sole current task");
      assert.equal(read.tasks[0]?.title, "Draft the quarterly plan");
      assert.equal(
        read.page.links(undefined).filter((one) => one.href === `/tasks/${w.open.id}`).length,
        1,
        "Draft the quarterly plan is linked once",
      );

      // Separate jump destinations: Work begins with Current tasks, Meetings
      // begins with Meetings and continues with Decisions.
      assert.deepEqual(read.jumpTargetTitles("#work"), ["Current tasks"], "Work lands on Current tasks");
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Meetings lands on Meetings");
      assert.deepEqual(read.jumpTargetTitles("#profile"), ["Profile"], "Profile lands on Profile");

      // The five populated Profile fields, in stored order.
      assert.deepEqual(
        read.profile.map((fact) => fact.label),
        ["Background", "Contacts", "Stakeholders", "Requirements", "Objectives"],
        "the Profile panel states its five populated fields",
      );
      // Four Add project destinations, one per engagement, all distinct.
      assert.equal(
        new Set(read.engagements.map((one) => one.addProject?.href)).size,
        expected.length,
        "each engagement carries its own Add project",
      );
    } finally {
      await server.close();
    }
  });

  it("D2: keeps the initials tile readable against the banner in both themes", async () => {
    // The tile is read the way a browser paints it: its own effective fill and
    // ink resolved through the served sheet, checked as a WCAG contrast ratio
    // against the banner it actually sits on, in both themes. The banner keeps
    // its navy ground in either theme, so the check fails when the tile takes
    // the base information fill — in the dark theme that fill (#293857) sits at
    // 1.04:1 on the banner (#27386b) and the whole tile disappears — and passes
    // with the client-only palette pair the banner's ground needs.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const hero = read.header!.element;
      const tile = classed(read.page, hero, "hero-initial");
      assert.ok(tile !== undefined, "the hero carries the initials tile");
      assert.equal(visibleText(tile!), "NA", "the tile spells the stored name's initials");
      for (const theme of THEMES) {
        const banner = effectiveCss(style, frameOf(hero), { width: 1366, theme });
        const bannerFill = (banner.get("background-color") ?? banner.get("background") ?? "").toLowerCase();
        assert.match(bannerFill, /^#[0-9a-f]{6}$/, `${theme}: the banner paints a colour`);
        const tileCss = effectiveCss(style, frameOf(tile!), { width: 1366, theme });
        const fill = (tileCss.get("background-color") ?? tileCss.get("background") ?? "").toLowerCase();
        const ink = (tileCss.get("color") ?? "").toLowerCase();
        assert.match(fill, /^#[0-9a-f]{6}$/, `${theme}: the tile keeps its own fill`);
        assert.match(ink, /^#[0-9a-f]{6}$/, `${theme}: the tile keeps its own ink`);
        // The tile stands visibly apart from the banner it sits on.
        assert.ok(
          contrast(fill, bannerFill) >= 3,
          `${theme}: the initials tile stands apart from the banner (got ${contrast(fill, bannerFill).toFixed(2)}:1)`,
        );
        assert.notEqual(fill, bannerFill, `${theme}: the tile does not disappear into the banner`);
        // Its letters stay readable on its own fill.
        assert.ok(
          contrast(ink, fill) >= 4.5,
          `${theme}: the initials letters are readable on their tile (got ${contrast(ink, fill).toFixed(2)}:1)`,
        );
        // The semantic information colours stay untouched by the client pair,
        // and in the dark theme they are exactly what the check above would
        // reject: the base information fill sinks into the banner. So the tile's
        // contrast is a real regression — undoing the client palette fails it.
        const tokens = themeTokens(style, theme);
        assert.notEqual(tokens.get("--client-initial-bg"), tokens.get("--info-bg"), `${theme}: the tile fill is not the shared information fill`);
        assert.notEqual(tokens.get("--client-initial-text"), tokens.get("--info-text"), `${theme}: the tile ink is not the shared information ink`);
        if (theme === "dark") {
          const baseFill = tokens.get("--info-bg")!.toLowerCase();
          const baseInk = tokens.get("--info-text")!.toLowerCase();
          assert.ok(
            contrast(baseFill, bannerFill) < 3,
            `dark: the base information fill would sink into the banner (got ${contrast(baseFill, bannerFill).toFixed(2)}:1)`,
          );
          assert.ok(
            contrast(baseInk, baseFill) >= 4.5,
            "dark: the base pair was readable on itself, so only the pair's ground was wrong",
          );
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("client page: the priority glyphs D1 shares with Home", () => {
  it("draws the same named glyph beside the same word on the client and on Home", async () => {
    // Local noon on 5 December 2026: Draft is overdue, Call is due today and
    // File falls inside Home's seven-day look-ahead.
    const server = await running(() => new Date(2026, 11, 5, 12, 0, 0));
    try {
      const client = await server.store.createClient({ name: "Acme & Co" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      assert.equal(client.id, "client-1");
      const base = { clientId: client.id, engagementId: engagement.id, owner: "Sam", status: "open" as const };
      const draft = await server.store.createTask({ ...base, title: "Draft", priority: "high", dueDate: "2026-12-04" });
      const call = await server.store.createTask({ ...base, title: "Call", priority: "normal", dueDate: "2026-12-05" });
      const file = await server.store.createTask({ ...base, title: "File", priority: "low", dueDate: "2026-12-07" });
      const expected: Array<[Task, string, string]> = [
        [draft, "High", "high"],
        [call, "Normal", "flag"],
        [file, "Low", "low"],
      ];

      const clientPage = await send(server.origin, `/clients/${client.id}`);
      assert.equal(clientPage.status, 200, clientPage.body);
      const read = new ClientPage(clientPage.body);
      const tasks = read.section("current-tasks");
      assert.ok(tasks !== undefined, "the client page draws its Current tasks panel");
      assert.equal(tasks!.link("Add task")?.href, `/new/task?client=${client.id}`);
      for (const [task, word, glyph] of expected) {
        const row = tasks!.row(task.id);
        assert.ok(row !== undefined, `the client page draws ${task.title}`);
        assert.equal(row!.title, task.title, `the row links the stored ${task.title}`);
        assert.equal(row!.href, `/tasks/${task.id}`, `the ${task.title} title links its own detail`);
        assert.equal(row!.editHref, `/tasks/${task.id}/edit`, `the ${task.title} pencil opens its edit`);
        assert.equal(row!.priority, word, `the ${task.title} row prints its own priority word`);
        assert.equal(row!.priorityGlyph, glyph, `the ${task.title} row draws the named ${glyph} glyph`);
        assert.equal(row!.owner, "Sam", `the ${task.title} row names its owner`);
        assert.equal(row!.datetime, task.dueDate, `the ${task.title} row states its stored day`);
      }

      const homePage = await send(server.origin, "/");
      assert.equal(homePage.status, 200, homePage.body);
      const home = readHome(homePage.body);
      const placed: Array<[string, readonly string[]]> = [
        ["Overdue tasks", [draft.id]],
        ["Tasks due soon", [call.id, file.id]],
      ];
      for (const [title, ids] of placed) {
        assert.deepEqual(
          homeRowsOf(home, title).map((row) => row.id),
          ids,
          `${title} groups these tasks by their own days on 5 December`,
        );
      }
      for (const [task, word, glyph] of expected) {
        const title = homeRowsOf(home, "Overdue tasks").some((row) => row.id === task.id)
          ? "Overdue tasks"
          : "Tasks due soon";
        const row = homeRowsOf(home, title).find((one) => one.id === task.id);
        assert.ok(row !== undefined, `Home shows ${task.title} in ${title}`);
        assert.equal(homeField(row!, "title").href, `/tasks/${task.id}`, `Home links ${task.title} to its detail`);
        // Home supplies the word `priority` to assistive technology beside the
        // shared word, so the field reads the two together.
        assert.equal(homeField(row!, "priority").text, `${word} priority`, `Home prints ${word} beside ${task.title}`);
        assert.equal(glyphIn(homeField(row!, "priority").element), glyph,
          `Home draws the same ${glyph} glyph for ${task.title}`);
      }
    } finally {
      await server.close();
    }
  });
});

describe("client page: the blocker panel and both tally scopes", () => {
  it("D3: shows one alert-headed Open blockers card after Current tasks and both four-column tallies", async () => {
    // A fresh fixture: Await finance approval is the client's first work item,
    // so it holds item-1; Pricing review then carries one task in each workflow
    // status and Q1 growth plan carries one direct Open task, giving the
    // project four counts of 1 and the engagement 2, 1, 1, 1.
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Q1 growth plan",
        status: "planned",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Pricing review",
        status: "planned",
      });
      const blocker = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        kind: "blocker",
        title: "Await finance approval",
        state: "open",
      });
      assert.equal(blocker.id, "item-1", "the blocker holds the first work item id");
      const projectBase = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
      for (const status of ["open", "in_progress", "waiting", "done"] as const) {
        await server.store.createTask({ ...projectBase, title: `Pricing ${status}`, status });
      }
      const direct = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Book the review room",
        status: "open",
      });
      assert.equal(direct.status, "open");

      const page = await send(server.origin, `/clients/${client.id}`);
      assert.equal(page.status, 200, "the client page is served");
      const read = new ClientPage(page.body);

      // The two scopes' counts, read by stored id.
      assert.deepEqual(projectCounts(read, engagement.id, project.id).map((one) => [one.count, one.wording]), [
        [1, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ], "the project counts one task in each status");
      assert.deepEqual(engagementTally(read, engagement.id).map((one) => [one.count, one.wording]), [
        [2, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ], "the engagement counts its direct Open task as well");

      // The whole panel sequence, with the blocker card between Current tasks
      // and Meetings.
      assert.deepEqual(
        read.sections.map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Open blockers", "Meetings", "Decisions", "Record management"],
        "the panels read down the page with Open blockers after Current tasks",
      );

      // The blocker card's own heading: one panel head carrying an alert glyph
      // that is decorative, and the single linked row with its kind, its state
      // and its pencil.
      const blockers = read.section("open-blockers");
      assert.ok(blockers !== undefined, "the page draws its Open blockers panel");
      assert.equal(blockers!.title, "Open blockers");
      const heads = read.page.within(blockers!.element, "data-panel-head");
      assert.equal(heads.length, 1, "the blocker card carries one panel head");
      // The heading's glyph is the shared alert icon, drawn decoratively: the
      // same rendered glyph the icon renderer supplies, inside an aria-hidden
      // tile that assistive technology skips.
      assert.ok(heads[0]!.outer.includes(icon("alert")), "the heading draws the shared alert glyph");
      const glyphTile = heads[0]!.children.find((one) => one.children.some((child) => child.tag === "svg"));
      assert.ok(glyphTile !== undefined, "the heading carries its glyph tile");
      const glyph = read.page.descendants(glyphTile).find((one) => one.tag === "svg");
      assert.equal(attrOf(glyph, "aria-hidden"), "true", "the heading's glyph is decorative");
      assert.deepEqual(blockers!.rows.map((one) => one.id), [blocker.id], "the card holds the single open blocker");
      const row = blockers!.row(blocker.id);
      assert.ok(row !== undefined, "the blocker row is read by its stored id");
      assert.equal(row!.title, "Await finance approval", "the row links the stored title");
      assert.equal(row!.href, `/items/${blocker.id}`, "the row links its own detail");
      assert.equal(row!.kind, "Blocker", "the row names its kind");
      assert.equal(row!.status, "Open", "the row badges its open state");
      assert.equal(row!.editHref, `/items/${blocker.id}/edit`, "the row's pencil opens its edit");
      // Exactly one action offers a work item, and it lives in Decisions.
      assert.equal(read.section("decisions")?.link("Add work item")?.href, `/new/work-item?client=${client.id}`);
      assert.equal(blockers!.link("Add work item"), undefined, "the blocker card carries no creation action");
      assert.equal(read.sections.at(-1)?.title, "Record management", "Record management closes the page");

      // The same page with no open blocker omits the panel entirely, and the
      // Work destination still begins with Current tasks.
      await server.store.updateItem(blocker.id, { state: "closed" });
      const closedPage = await send(server.origin, `/clients/${client.id}`);
      assert.equal(closedPage.status, 200);
      const closedRead = new ClientPage(closedPage.body);
      assert.equal(closedRead.section("open-blockers"), undefined, "an empty blocker group is omitted");
      assert.deepEqual(closedRead.jumpTargetTitles("#work"), ["Current tasks"], "Work still lands on Current tasks");
      assert.deepEqual(
        closedRead.sections.map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
        "the closed blocker leaves no card behind",
      );
    } finally {
      await server.close();
    }
  });
});
