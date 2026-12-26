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
import { renderPage } from "../src/html.ts";
import { attrOf, glyphIn, visibleText, type Page, type PageElement } from "./page-reader.ts";
import { icon } from "../src/ui-icons.ts";
import type { Client, Engagement, Meeting, Project, Task, WorkItem } from "../src/store.ts";
import { servedStyles } from "./stylesheet.ts";
import {
  browserStyles,
  computedColorAlpha,
  computedContrast,
  computedPixel,
  computedStyle,
  computedTokens,
  focusedStyle,
  hoverStyle,
  isPaintedColor,
  restingStyle,
  sameComputedColor,
  swapLinkAndVisited,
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

/** POST a url-encoded form to the running server over loopback HTTP. */
function post(
  origin: string,
  path: string,
  form: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly body: string; readonly location: string }> {
  const body = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(path, origin),
      {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
          origin,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            location: String(response.headers.location ?? ""),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

async function running(
  now?: () => Date,
  workspace?: string,
): Promise<{ readonly origin: string; readonly store: Store; close(): Promise<void> }> {
  // An explicit workspace directory lets a case close this server and store,
  // then reopen the same directory to read what was persisted.
  const store = await openStore(workspace ?? tempDir());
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

/** A computed colour serialized as `rgb(...)` for a readable message. */
function describeColor(value: string): string {
  return JSON.stringify(value);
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

/**
 * Open the phone Menu disclosure so the Location breadcrumb inside it is
 * shown, and confirm the Menu reports itself open.
 */
async function openPhoneMenu(view: BrowserPage): Promise<void> {
  const summary = view.locator('[data-shell="phone-menu"] > summary');
  assert.equal(await summary.count(), 1, "the phone Menu summary is drawn once");
  await summary.click();
  const open = await view.locator('[data-shell="phone-menu"]').evaluate((element) => element.hasAttribute("open"));
  assert.ok(open, "the phone Menu opens");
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
      const crumbAnchor = read.page.elements.find(
        (element) =>
          element.tag === "a" &&
          visibleText(element) === "Northwind Advisory" &&
          element.ancestors.some((one) => one.tag === "nav" && attrOf(one, "aria-label") === "Location"),
      );
      assert.ok(crumbAnchor !== undefined, "the Location row carries the client anchor");
      // The stylesheet keeps the client crumb's anchor wrapping inside its row
      // at rest in both themes, gives it no resting outline, and supplies the
      // shared visible 3 px focus indicator with a 2 px offset when the
      // keyboard reaches it, so the stored name stays readable either way.
      for (const theme of THEMES) {
        for (const width of [390, 1366]) {
          await browserFixture.withPage(
            { origin: server.origin, path: `${path}` },
            { width, theme },
            async (view) => {
              if (width < 901) await openPhoneMenu(view);
              const crumb = view.getByRole("navigation", { name: "Location" }).getByRole("link", {
                name: "Northwind Advisory",
                exact: true,
              });
              assert.equal(await crumb.count(), 1, `${theme} ${width}: the Location row carries the client anchor`);
              const atRest = await restingStyle(view, crumb, ["overflow-wrap", "max-width", "outline-style", "outline-width"]);
              assert.equal(atRest["overflow-wrap"], "anywhere", `${theme} ${width}: the client name wraps rather than being cut`);
              assert.equal(atRest["max-width"], "100%", `${theme} ${width}: the anchor stays inside its row`);
              assert.equal(atRest["outline-style"], "none", `${theme} ${width}: no resting outline`);
              const focused = await focusedStyle(
                view,
                crumb,
                ["outline-style", "outline-width", "outline-color", "outline-offset"],
                `${theme} ${width} client crumb`,
              );
              assert.equal(focused["outline-style"], "solid", `${theme} ${width}: the focus outline is drawn`);
              assert.equal(computedPixel(focused["outline-width"]!, `${theme} ${width} outline`), 3, `${theme} ${width}: the 3 px focus outline`);
              assert.ok(isPaintedColor(focused["outline-color"]!), `${theme} ${width}: the outline is painted`);
              assert.equal(computedPixel(focused["outline-offset"]!, `${theme} ${width} offset`), 2, `${theme} ${width}: the 2 px offset`);
            },
          );
        }
      }

      // The card order the approved mockup draws: Profile beside Engagements,
      // Current tasks with the Open blockers card beneath it on the left,
      // Meetings with the Decisions card beneath it on the right, then Record
      // management last.
      assert.deepEqual(
        read.sections.filter((section) => !section.nested).map((section) => section.title),
        ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
      );
      const at = (marker: string): number => main.indexOf(`${marker} class=`);
      assert.ok(at('data-panel="profile"') < at('data-panel="engagements"'), "Profile leads the upper pair");
      assert.ok(at('data-work-group="current-tasks"') < at('data-work-group="work-items"'), "Current tasks leads the Work stack");
      assert.ok(at('data-work-group="work-items"') < at('data-panel="meetings"'), "Work items closes the Work stack before Meetings");
      assert.ok(at('data-panel="meetings"') < at('data-work-group="decisions"'), "Decisions follows Meetings in the right column");
      assert.ok(at('data-work-group="decisions"') < at('data-panel="record-management"'), "Decisions closes the right column before Record management");
      // The jump destinations: the Work stack carries Current tasks and the
      // Work items card, the Meetings stack carries Meetings then Decisions.
      assert.deepEqual(read.jumpTargetTitles("#work"), ["Current tasks", "Work items"], "the Work jump lands on the Work stack cards");
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "the Meetings jump lands on Meetings then Decisions");

      // Each card states its own decorative glyph in its own header. Record
      // management is the page's footer rather than a card: the archive glyph
      // rides its own disclosure below a plain section heading. A nested work
      // category states its own icon-led band heading instead of a card head.
      for (const section of read.sections.filter((one) => !one.nested && one.title !== "Record management")) {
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

      // The Work items card owns the page's one creation link in its header,
      // beside its counted Show closed switch, and the Decisions card that
      // closes the right column beside Meetings carries none: its open
      // decisions keep their kind, state chip and pencil.
      const workItems = read.section("work-items");
      assert.ok(workItems !== undefined, "the Work items card is read by its own key");
      assert.equal(workItems!.title, "Work items");
      assert.equal(workItems!.link("Add work item")?.href, `/new/work-item?client=${w.client.id}`);
      const decisions = read.section("decisions");
      assert.ok(decisions !== undefined, "the Decisions card is drawn");
      assert.equal(decisions!.title, "Decisions");
      assert.equal(decisions!.link("Add work item"), undefined, "the Decisions card offers no creation action");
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
      // keyboard focus, and keep the shared 3 px focus outline. Every reading is
      // the browser's own computed colour on the live anchor, at both widths in
      // both themes, with the visited state observed on its own disposable page.
      const titles: readonly { readonly name: string; readonly href: string; readonly label: string }[] = [
        { name: "engagement", href: `/engagements/${w.engagement.id}`, label: "Q1 growth plan" },
        { name: "project", href: `/projects/${w.project.id}`, label: "Pricing review" },
        { name: "task", href: `/tasks/${w.open.id}`, label: "Draft the quarterly plan" },
        { name: "meeting", href: `/meetings/${w.meeting.id}`, label: "Weekly check-in" },
        { name: "decision", href: `/items/${w.decision.id}`, label: "Pricing sheet is out of date" },
      ];
      const adds: readonly { readonly name: string; readonly href: string }[] = [
        { name: "Add engagement", href: `${path}/engagements/new` },
        { name: "Add project", href: `/engagements/${w.engagement.id}/projects/new` },
        { name: "Add meeting", href: `/new/meeting?client=${w.client.id}` },
      ];
      const addTaskHref = `/new/task?client=${w.client.id}`;
      const addItemHref = `/new/work-item?client=${w.client.id}`;
      const pencilHref = `/tasks/${w.open.id}/edit`;
      for (const theme of THEMES) {
        for (const width of [390, 1366]) {
          const at = `${width}px ${theme}`;
          await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
            const tokens = await computedTokens(view, [
              "--text",
              "--accent",
              "--muted",
              "--on-accent",
              "--surface-muted",
            ]);
            for (const one of titles) {
              const title = view.locator(`a[href="${one.href}"]`).filter({ hasText: one.label });
              assert.equal(await title.count(), 1, `${at}: the ${one.name} title anchor is drawn once`);
              const rest = await restingStyle(view, title, ["color", "outline-style", "outline-width"]);
              assert.ok(sameComputedColor(rest["color"]!, tokens.colors["--text"]!),
                `${at}: the resting ${one.name} title takes the reading ink (${describeColor(rest["color"]!)})`);
              assert.equal(rest["outline-style"], "none", `${at}: the resting ${one.name} title draws no outline`);
              const hovered = await hoverStyle(view, title, ["color", "text-decoration-line"]);
              assert.ok(sameComputedColor(hovered["color"]!, tokens.colors["--accent"]!),
                `${at}: hovering the ${one.name} title takes the accent (${describeColor(hovered["color"]!)})`);
              const focused = await focusedStyle(
                view,
                title,
                ["color", "outline-style", "outline-width", "outline-color", "outline-offset"],
                `${at} ${one.name} title`,
              );
              assert.ok(sameComputedColor(focused["color"]!, tokens.colors["--accent"]!),
                `${at}: the keyboard-focused ${one.name} title takes the accent (${describeColor(focused["color"]!)})`);
              assert.equal(focused["outline-style"], "solid", `${at}: the ${one.name} title draws the focus outline`);
              assert.equal(computedPixel(focused["outline-width"]!, `${at} ${one.name} outline`), 3, `${at}: the 3 px focus outline`);
              assert.ok(isPaintedColor(focused["outline-color"]!), `${at}: the ${one.name} outline is painted`);
              assert.equal(computedPixel(focused["outline-offset"]!, `${at} ${one.name} offset`), 2, `${at}: the 2 px offset`);
            }
            const titlesVisited: readonly { readonly name: string; readonly selector: string }[] = titles.map((one) => ({
              name: one.name,
              selector: `a[href="${one.href}"]`,
            }));
            await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (visit) => {
              await swapLinkAndVisited(visit);
              for (const one of titlesVisited) {
                const title = visit.locator(one.selector).first();
                const visited = await restingStyle(visit, title, ["color"]);
                assert.ok(sameComputedColor(visited["color"]!, tokens.colors["--text"]!),
                  `${at}: a visited ${one.name} title keeps the reading ink (${describeColor(visited["color"]!)})`);
              }
            });

            // The three secondary Add actions keep their accent words, the filled
            // Add task and Add work item their inverted pair, and the row pencil
            // the muted ink of its own glyph.
            for (const one of adds) {
              const add = view.locator(`a[href="${one.href}"]`).filter({ hasText: one.name });
              assert.equal(await add.count(), 1, `${at}: the ${one.name} action is on the page`);
              const rest = await restingStyle(view, add, ["color"]);
              assert.ok(sameComputedColor(rest["color"]!, tokens.colors["--accent"]!),
                `${at}: ${one.name} keeps its accent word (${describeColor(rest["color"]!)})`);
            }
            for (const [name, href] of [["Add task", addTaskHref], ["Add work item", addItemHref]] as const) {
              const filledAdd = view.locator(`a[href="${href}"]`).filter({ hasText: name });
              assert.equal(await filledAdd.count(), 1, `${at}: the filled ${name} is on the card header`);
              const filled = await restingStyle(view, filledAdd, ["background-color", "color"]);
              assert.ok(sameComputedColor(filled["background-color"]!, tokens.colors["--accent"]!),
                `${at}: ${name} is filled with the accent (${describeColor(filled["background-color"]!)})`);
              assert.ok(sameComputedColor(filled["color"]!, tokens.colors["--on-accent"]!),
                `${at}: ${name} reads its inverted pair (${describeColor(filled["color"]!)})`);
            }
            const pencil = view.locator(`a[href="${pencilHref}"]`);
            assert.equal(await pencil.count(), 1, `${at}: the task pencil is on the row`);
            const pencilRest = await restingStyle(view, pencil, ["color"]);
            assert.ok(sameComputedColor(pencilRest["color"]!, tokens.colors["--muted"]!),
              `${at}: the pencil keeps its muted ink (${describeColor(pencilRest["color"]!)})`);
            const glyph = pencil.locator("svg");
            assert.equal(await glyph.count(), 1, `${at}: the pencil draws one glyph`);
            const stroke = await glyph.evaluate((element) => {
              const style = getComputedStyle(element);
              return { stroke: style.stroke, strokeWidth: style.strokeWidth, hidden: style.display === "none" };
            });
            assert.ok(sameComputedColor(stroke.stroke, tokens.colors["--muted"]!),
              `${at}: the pencil glyph strokes in the muted ink (${describeColor(stroke.stroke)})`);
            assert.ok(computedPixel(stroke.strokeWidth, `${at} pencil stroke`).valueOf() > 0, `${at}: the pencil stroke paints`);
            assert.equal(stroke.hidden, false, `${at}: the pencil glyph is drawn`);
          });
        }
      }
    } finally {
      await server.close();
    }
  });

  it("distinguishes the visited branch on an ordinary anchor of the shared sheet", async () => {
    // The visited observation is exercised on an ordinary prose anchor in a
    // rendered document that links the shared stylesheet: the ordinary link
    // takes the live --link colour at rest and the live --visited colour once
    // the rules' link and visited alternatives are exchanged on a disposable
    // page, so the two branches are genuinely distinguishable.
    const rendered = renderPage(
      "Visited anchor",
      '<p><a id="ordinary" href="/somewhere">An ordinary link</a></p>',
    );
    for (const theme of THEMES) {
      await browserFixture.withPage({ html: rendered.html }, { width: 390, theme }, async (view) => {
        const tokens = await computedTokens(view, ["--link", "--visited"]);
        assert.ok(!sameComputedColor(tokens.colors["--link"]!, tokens.colors["--visited"]!),
          `${theme}: the sheet paints distinct link and visited inks`);
        const anchor = view.locator("#ordinary");
        const atRest = await restingStyle(view, anchor, ["color"]);
        assert.ok(sameComputedColor(atRest["color"]!, tokens.colors["--link"]!),
          `${theme}: an ordinary anchor reads the link ink at rest (${describeColor(atRest["color"]!)})`);
        await browserFixture.withPage({ html: rendered.html }, { width: 390, theme }, async (visit) => {
          await swapLinkAndVisited(visit);
          const visited = await restingStyle(visit, visit.locator("#ordinary"), ["color"]);
          assert.ok(sameComputedColor(visited["color"]!, tokens.colors["--visited"]!),
            `${theme}: the visited anchor reads the visited ink (${describeColor(visited["color"]!)})`);
          assert.ok(!sameComputedColor(visited["color"]!, atRest["color"]!),
            `${theme}: the visited branch is distinguishable from the resting one`);
        });
      });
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
    // The phone rules are read the way the browser lays them out: the Edit
    // client action spans the whole identity grid row rather than sitting in a
    // typo'd selector that matches nothing, the heading takes the phone size,
    // and a longer stored name still wraps instead of widening the page.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const longName = "Northwind Advisory and International Holdings";
      const path = `/clients/${w.client.id}`;
      const read = new ClientPage((await send(server.origin, path)).body);
      const hero = read.header!.element;
      assert.ok(hero !== undefined, "the page opens on its composed client header");
      const edit = read.page.links(hero).find((anchor) => visibleText(anchor) === "Edit client");
      assert.ok(edit !== undefined, "the hero carries its Edit client action");
      const heading = read.page.descendants(hero).find((element) => element.tag === "h1");
      assert.ok(heading !== undefined, "the hero carries the page's one heading");
      assert.equal(read.page.first(hero, "data-fact")?.tag, "span", "the hero opens on its initials tile");
      for (const theme of THEMES) {
        for (const width of [390, 560]) {
          await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
            const at = `${theme} ${width}`;
            const tile = view.locator("[data-fact=initials]");
            const headingLoc = view.locator("header[data-client-header] h1");
            const editLoc = view.locator(`header[data-client-header] a[href$="/edit"]`).filter({ hasText: "Edit client" });
            assert.equal(await tile.count(), 1, `${at}: the hero carries the initials tile`);
            assert.equal(await headingLoc.count(), 1, `${at}: the hero carries the page's one heading`);
            assert.equal(await editLoc.count(), 1, `${at}: the hero carries its Edit client action`);
            const layout = await view.evaluate(() => {
              const boxOf = (element: Element) => {
                const rect = element.getBoundingClientRect();
                return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
              };
              const header = document.querySelector("[data-client-header]")!;
              const identity = header.querySelector(".client-head-text")!;
              return {
                header: boxOf(header),
                identity: boxOf(identity),
                tile: boxOf(document.querySelector("[data-fact=initials]")!),
                heading: boxOf(header.querySelector("h1")!),
                edit: boxOf(header.querySelector("a[href$='/edit']")!),
                headingText: (header.querySelector("h1")!.textContent ?? "").trim(),
                headingClipped: header.querySelector("h1")!.scrollWidth > header.querySelector("h1")!.clientWidth + 1,
              };
            });
            const tileBox = layout.tile;
            const headingBox = layout.heading;
            const editBox = layout.edit;
            assert.equal(Math.round(tileBox.width), 50, `${at}: the 50 px initials tile`);
            assert.equal(Math.round(tileBox.height), 50, `${at}: the 50 px initials tile`);
            // The tile sits beside the complete name: it opens the identity
            // block at its top, to the left of the heading, and the whole stored
            // name is printed inside the banner without clipping.
            assert.ok(Math.abs(tileBox.top - layout.identity.top) <= LAYOUT_EPSILON, `${at}: the tile aligns with the top of the identity block`);
            assert.ok(headingBox.left >= tileBox.right - LAYOUT_EPSILON, `${at}: the name begins beside the tile`);
            assert.equal(layout.headingText, "Northwind Advisory", `${at}: the complete stored name is printed`);
            assert.equal(layout.headingClipped, false, `${at}: the name is not clipped`);
            assert.ok(headingBox.right <= layout.header.right + LAYOUT_EPSILON, `${at}: the name stays inside the banner`);
            assert.ok(headingBox.top >= layout.header.top - LAYOUT_EPSILON && headingBox.bottom <= layout.header.bottom + LAYOUT_EPSILON,
              `${at}: the name stays inside the banner's height`);
            const headingStyle = await restingStyle(view, headingLoc, ["font-size", "white-space", "overflow-wrap"]);
            assert.equal(computedPixel(headingStyle["font-size"]!, `${at} heading`), 28, `${at}: the phone heading size`);
            assert.equal(headingStyle["overflow-wrap"], "anywhere", `${at}: a long name wraps`);
            assert.equal(headingStyle["white-space"], "normal", `${at}: the name is allowed to wrap`);
            // Edit client sits on its own row below the identity block: it
            // spans the identity grid's whole width rather than sharing the
            // name's line, starts at the left edge and keeps a real hit area.
            assert.ok(editBox.top >= Math.max(tileBox.bottom, headingBox.bottom) - LAYOUT_EPSILON,
              `${at}: Edit client drops onto its own row below the identity block`);
            // The hero's action group (Start timer then Edit client) drops onto
            // its own row below the identity block, starting at the left edge
            // and staying inside the banner with real hit areas on both controls.
            const groupLoc = view.locator("header[data-client-header] [data-record-actions]");
            assert.equal(await groupLoc.count(), 1, `${at}: the hero carries its record action group`);
            const groupBox = await groupLoc.boundingBox();
            assert.ok(groupBox !== null, `${at}: the action group is laid out`);
            assert.ok(groupBox!.y >= Math.max(tileBox.bottom, headingBox.bottom) - LAYOUT_EPSILON,
              `${at}: the action group drops onto its own row below the identity block`);
            assert.ok(groupBox!.x <= Math.min(tileBox.left, headingBox.left) + LAYOUT_EPSILON,
              `${at}: the action group starts its row`);
            assert.ok(groupBox!.x + groupBox!.width <= layout.header.right + LAYOUT_EPSILON,
              `${at}: the action group stays inside the banner`);
            const groupActions = await groupLoc.evaluate((element) =>
              Array.from(element.querySelectorAll("a, button")).map((one) => (one.textContent ?? "").trim()),
            );
            assert.deepEqual(groupActions, ["Start timer", "Edit client"], `${at}: Start timer precedes Edit client`);
            assert.ok(editBox.right <= layout.header.right + LAYOUT_EPSILON, `${at}: Edit client stays inside the banner`);
            const editStyle = await restingStyle(view, editLoc, ["min-height", "justify-self"]);
            assert.ok(computedPixel(editStyle["min-height"]!, `${at} Edit client`) >= 24, `${at}: a real target`);
            // The jump strip trims its inline padding but keeps its hit height, and
            // the board link keeps its auto start margin so it reaches the edge.
            const jump = view.getByRole("navigation", { name: "Client sections" });
            const profile = jump.getByRole("link", { name: "Profile", exact: true });
            assert.equal(await profile.count(), 1, `${at}: the jump strip opens on Profile`);
            const jumpStyle = await restingStyle(view, profile, ["padding-left", "padding-right", "min-height", "outline-style"]);
            assert.equal(computedPixel(jumpStyle["padding-left"]!, `${at} jump link`), 4, `${at}: trimmed inline padding`);
            assert.ok(computedPixel(jumpStyle["min-height"]!, `${at} jump link`) >= 44, `${at}: the hit area is kept`);
            const board = jump.getByRole("link", { name: "Client board", exact: true });
            assert.equal(await board.count(), 1, `${at}: the jump strip ends on the board link`);
            const boardStyle = await restingStyle(view, board, ["flex-wrap"]);
            assert.equal(boardStyle["flex-wrap"], "nowrap", `${at}: its glyphs stay with its label`);
            // The board link reaches the trailing edge of its row with both its
            // glyphs and its whole label on one line.
            const jumpBox = await jump.boundingBox();
            const boardBox = await board.boundingBox();
            assert.ok(jumpBox !== null && boardBox !== null, `${at}: the board link is laid out`);
            assert.ok(
              Math.abs(jumpBox!.x + jumpBox!.width - (boardBox!.x + boardBox!.width)) <= 24 + LAYOUT_EPSILON,
              `${at}: the board link reaches the trailing edge`,
            );
            const boardLines = await board.evaluate((element) => {
              const label = element.querySelector("span")!;
              const range = document.createRange();
              range.selectNodeContents(label);
              const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
              return {
                tops: new Set(rects.map((rect) => Math.round(rect.top))).size,
                labelText: (label.textContent ?? "").trim(),
                glyphs: element.querySelectorAll("svg").length,
                labelRight: label.getBoundingClientRect().right,
                boxRight: element.getBoundingClientRect().right,
              };
            });
            assert.equal(boardLines.glyphs, 2, `${at}: the board link carries both glyphs`);
            assert.equal(boardLines.labelText, "Client board", `${at}: the board link prints its whole label`);
            assert.equal(boardLines.tops, 1, `${at}: the board label stays on one line`);
            assert.ok(boardLines.labelRight <= boardLines.boxRight + LAYOUT_EPSILON, `${at}: the label stays inside the link`);
          });
        }
      }
      // A longer stored name still wraps inside the heading instead of
      // widening the page.
      await server.store.updateClient(w.client.id, { name: longName });
      for (const theme of THEMES) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 390, theme }, async (view) => {
          const headingLoc = view.locator("header[data-client-header] h1");
          assert.equal(await headingLoc.innerText(), longName, `${theme}: the complete stored name is printed`);
          const wrapped = await headingLoc.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
            const rect = element.getBoundingClientRect();
            return {
              lines: new Set(rects.map((one) => Math.round(one.top))).size,
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              right: rect.right,
              boxRight: element.closest("header")!.getBoundingClientRect().right,
            };
          });
          assert.ok(wrapped.lines >= 2, `${theme}: the long name wraps onto more than one line`);
          assert.ok(wrapped.scrollWidth <= wrapped.innerWidth, `${theme}: the long name never widens the page`);
          assert.ok(wrapped.right <= wrapped.boxRight + LAYOUT_EPSILON, `${theme}: the name stays inside the banner`);
        });
      }
      // Desktop keeps the larger heading — the client-specific token near the
      // reference's 41 px, above the shared 32 px scale — and the trailing Edit.
      for (const theme of THEMES) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 1366, theme }, async (view) => {
          const headingLoc = view.locator("header[data-client-header] h1");
          const headingStyle = await restingStyle(view, headingLoc, ["font-size"]);
          const size = computedPixel(headingStyle["font-size"]!, `${theme} desktop heading`);
          assert.ok(size >= 40 && size <= 42, `${theme}: the desktop client heading is near 41 px (got ${size})`);
          // The trailing action group (Start timer then Edit client) is the
          // hero's own trailing control at the desktop width, aligned to the
          // end of the banner's action track and holding the named Edit anchor.
          const actionsLoc = view.locator("header[data-client-header] [data-record-actions]");
          assert.equal(await actionsLoc.count(), 1, `${theme}: the hero carries its trailing action group`);
          const actionsStyle = await restingStyle(view, actionsLoc, ["justify-self"]);
          assert.equal(actionsStyle["justify-self"], "end", `${theme}: the trailing action group`);
          const editLoc = view.locator(`header[data-client-header] a[href$="/edit"]`).filter({ hasText: "Edit client" });
          assert.equal(await editLoc.count(), 1, `${theme}: the group holds the named Edit client anchor`);
          const editStyle = await restingStyle(view, editLoc, ["min-height"]);
          assert.ok(computedPixel(editStyle["min-height"]!, `${theme} Edit client`) >= 44, `${theme}: a real hit area`);
        });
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
      const hero = read.header!.element;
      const row = read.engagement(w.engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      const projectCard = read.page
        .descendants(row!.element)
        .find((element) => element.attrs.some((one) => one.name === "data-project-row"));
      assert.ok(projectCard !== undefined, "the project card is marked where it is rendered");
      const engagementsPanel = read.section("engagements");
      assert.ok(engagementsPanel !== undefined, "the Engagements panel is read by its own key");

      const chipIn = (scope: PageElement): PageElement => {
        const found = read.page.within(scope, "data-tone");
        assert.equal(found.length, 1, "the scope prints one status chip");
        return found[0]!;
      };
      const activeChip = chipIn(
        read.page.within(hero, "data-fact").find((element) => attrOf(element, "data-fact") === "status")!,
      );
      const engagementChip = chipIn(
        read.page.within(row!.element, "data-fact").find((element) => attrOf(element, "data-fact") === "name")!,
      );
      const projectHead = read.page
        .descendants(projectCard)
        .find((element) => attrOf(element, "data-value") === w.project.status);
      assert.ok(projectHead !== undefined, "the project heading states the stored status");
      const projectChip = chipIn(projectHead!);
      assert.equal(visibleText(activeChip), "Active", "the hero chips the stored Active");
      assert.equal(visibleText(engagementChip), "Planned", "the engagement chips its stored Planned");
      assert.equal(visibleText(projectChip), "Planned", "the project chips its stored Planned");
      const statusInk: Readonly<Record<string, string>> = {
        Open: "--text",
        "In progress": "--info-text",
        Waiting: "--warning-text",
        Done: "--success-text",
      };

      for (const theme of THEMES) {
        for (const width of [PHONE, 1366]) {
          const at = `${width}px ${theme}`;
          await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
            const tokens = await computedTokens(view, [
              "--surface",
              "--surface-muted",
              "--soft",
              "--success-bg",
              "--text",
              "--info-text",
              "--warning-text",
              "--success-text",
              "--featured",
            ]);
            const fills = async (selector: string, what: string): Promise<string> => {
              const locator = view.locator(selector).first();
              assert.equal(await locator.count(), 1, `${at}: ${what} is drawn once`);
              const style = await restingStyle(view, locator, ["background-color"]);
              assert.ok(isPaintedColor(style["background-color"]!), `${at}: ${what} paints a colour (${describeColor(style["background-color"]!)})`);
              return style["background-color"]!;
            };
            const neutral = tokens.colors["--surface-muted"]!;
            const soft = tokens.colors["--soft"]!;
            assert.ok(!sameComputedColor(neutral, soft), `${at}: the card's soft surface and the chip's neutral surface differ`);
            const projectCardFill = await fills('[data-project-row]', "the project card");
            assert.ok(sameComputedColor(projectCardFill, soft), `${at}: the project card takes the soft surface (${describeColor(projectCardFill)})`);
            const panelFill = await fills('[data-panel="engagements"]', "the Engagements panel");
            assert.ok(!sameComputedColor(panelFill, soft), `${at}: the inset card is distinguishable from its panel`);
            const engagementFill = await fills('[data-engagement-id] [data-fact="name"] [data-tone]', "the engagement chip");
            assert.ok(sameComputedColor(engagementFill, neutral), `${at}: the engagement chip is filled (${describeColor(engagementFill)})`);
            assert.ok(!sameComputedColor(engagementFill, panelFill), `${at}: the engagement chip stands off its panel`);
            const projectChipFill = await fills('[data-project-row] [data-tone]', "the project chip");
            assert.ok(sameComputedColor(projectChipFill, neutral), `${at}: the project chip is filled (${describeColor(projectChipFill)})`);
            assert.ok(!sameComputedColor(projectChipFill, soft), `${at}: the project chip stands off its inset card`);
            const heroFill = await fills("[data-client-header]", "the client banner");
            const activeFill = await fills('[data-client-header] [data-tone]', "the hero chip");
            assert.ok(sameComputedColor(activeFill, tokens.colors["--success-bg"]!),
              `${at}: the hero chip keeps its success fill (${describeColor(activeFill)})`);
            assert.ok(!sameComputedColor(activeFill, heroFill), `${at}: the hero chip stands off the banner`);

            const items = view.locator('[data-project-row] [data-count-scope="project"] li');
            assert.equal(await items.count(), 4, `${at}: the project prints its four labelled counts`);
            for (let index = 0; index < 4; index += 1) {
              const item = items.nth(index);
              const badge = item.locator("[data-tone]");
              const word = await badge.innerText();
              const ink = await restingStyle(view, badge, ["color", "background-color"]);
              assert.equal(ink["background-color"], "rgba(0, 0, 0, 0)", `${at}: the ${word} label takes no pill`);
              assert.ok(sameComputedColor(ink["color"]!, tokens.colors[statusInk[word]!]!),
                `${at}: the ${word} label reads its own status ink (${describeColor(ink["color"]!)})`);
              assert.ok(
                computedContrast(ink["color"]!, projectCardFill) >= 4.5,
                `${at}: the ${word} label is readable on the card (${computedContrast(ink["color"]!, projectCardFill).toFixed(2)}:1)`,
              );
              const figure = await item.locator("strong").innerText();
              assert.match(figure, /^\d+$/, `${at}: the ${word} count stays a figure`);
            }
          });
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

      const statusInk: Readonly<Record<string, string>> = {
        Open: "--text",
        "In progress": "--info-text",
        Waiting: "--warning-text",
        Done: "--success-text",
      };
      for (const theme of THEMES) {
        for (const width of [PHONE, 1366]) {
          const at = `${width}px ${theme}`;
          await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
            const tokens = await computedTokens(view, ["--text", "--info-text", "--warning-text", "--success-text"]);
            const panelLoc = view.locator('[data-panel="engagements"]');
            const panelFill = (await restingStyle(view, panelLoc, ["background-color"]))["background-color"]!;
            assert.ok(isPaintedColor(panelFill), `${at}: the Engagements panel paints its own surface`);
            const engagementItems = view.locator('[data-engagement-id] [data-count-scope="engagement"] li');
            assert.equal(await engagementItems.count(), 4, `${at}: the engagement tally prints its four labelled counts`);
            for (let index = 0; index < 4; index += 1) {
              const item = engagementItems.nth(index);
              const badge = item.locator("[data-tone]");
              const word = await badge.innerText();
              const ink = await restingStyle(view, badge, ["color", "background-color"]);
              assert.equal(ink["background-color"], "rgba(0, 0, 0, 0)", `${at}: the ${word} engagement label takes no pill`);
              assert.ok(sameComputedColor(ink["color"]!, tokens.colors[statusInk[word]!]!),
                `${at}: the ${word} engagement label reads its own status ink (${describeColor(ink["color"]!)})`);
              assert.ok(
                computedContrast(ink["color"]!, panelFill) >= 4.5,
                `${at}: the ${word} engagement label is readable on its panel (${computedContrast(ink["color"]!, panelFill).toFixed(2)}:1)`,
              );
              assert.match(await item.locator("strong").innerText(), /^\d+$/, `${at}: the ${word} engagement count stays a figure`);
            }
          });
        }
      }
    } finally {
      await server.close();
    }
  });
});

/** The phone width the two tally scopes and the task row are measured at. */
const PHONE = 390;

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

      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);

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

      // Read the two scopes as the browser lays them out at the phone width:
      // four resolved grid tracks in one row, each figure over its complete
      // caption, each caption inside its own track and separated from the next
      // by at least the layout's own gap, and the whole list inside the content
      // edges of the card that carries it.
      for (const scope of ["project", "engagement"] as const) {
        for (const theme of THEMES) {
          const at = `${scope} ${theme}`;
          await browserFixture.withPage({ origin: server.origin, path }, { width: PHONE, theme }, async (view) => {
            const tokens = await computedTokens(view, ["--space-2"]);
            const scopeSelector = `[data-count-scope="${scope}"]`;
            const list = view.locator(scopeSelector).first();
            assert.equal(await list.count(), 1, `${at}: the ${scope} prints its own counts`);
            const geometry = await list.evaluate((element) => {
              const boxOf = (rect: DOMRect): {
                left: number; top: number; right: number; bottom: number; width: number; height: number;
              } => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
              const card = element.closest("[data-project-row]") ?? element.closest("[data-panel]") ?? element.parentElement!;
              const cardStyle = getComputedStyle(card);
              const cardRect = card.getBoundingClientRect();
              const items = Array.from(element.children)
                .filter((child) => child.tagName === "LI")
                .map((item) => {
                  const figure = item.querySelector("strong")!;
                  const caption = item.querySelector("[data-tone]")!;
                  const fragments: ReturnType<typeof boxOf>[] = [];
                  const walker = document.createTreeWalker(caption, NodeFilter.SHOW_TEXT);
                  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                    if ((node.textContent ?? "").trim() === "") continue;
                    const range = document.createRange();
                    range.selectNodeContents(node);
                    for (const rect of Array.from(range.getClientRects())) {
                      if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
                    }
                  }
                  return {
                    box: boxOf(item.getBoundingClientRect()),
                    figure: boxOf(figure.getBoundingClientRect()),
                    caption: boxOf(caption.getBoundingClientRect()),
                    fragments,
                    captionText: (caption.textContent ?? "").trim(),
                  };
                });
              return {
                list: boxOf(element.getBoundingClientRect()),
                card: boxOf(cardRect),
                content: {
                  left: cardRect.left + parseFloat(cardStyle.paddingLeft) + parseFloat(cardStyle.borderLeftWidth),
                  right: cardRect.right - parseFloat(cardStyle.paddingRight) - parseFloat(cardStyle.borderRightWidth),
                },
                wrapper: boxOf(element.parentElement!.getBoundingClientRect()),
                items,
              };
            });
            const tracks = await restingStyle(view, list, ["grid-template-columns"]);
            const resolved = tracks["grid-template-columns"]!.trim().split(/\s+/).map((one) => computedPixel(one, `${at} track`));
            assert.equal(resolved.length, 4, `${at}: the ${scope} tally resolves four tracks (${tracks["grid-template-columns"]})`);
            assert.ok(resolved.every((one) => one > 0), `${at}: every ${scope} track has width`);
            assert.equal(geometry.items.length, 4, `${at}: the ${scope} tally holds four groups`);
            assert.ok(geometry.list.left >= geometry.card.left - LAYOUT_EPSILON, `${at}: the ${scope} tally starts inside its card`);
            assert.ok(geometry.list.right <= geometry.card.right + LAYOUT_EPSILON, `${at}: the ${scope} tally ends inside its card`);
            assert.ok(geometry.list.left >= geometry.content.left - LAYOUT_EPSILON, `${at}: the ${scope} tally clears the card's leading gutter`);
            assert.ok(geometry.list.right <= geometry.content.right + LAYOUT_EPSILON, `${at}: the ${scope} tally clears the card's trailing gutter`);
            assert.ok(geometry.wrapper.left >= geometry.card.left - LAYOUT_EPSILON, `${at}: the ${scope} wrapper starts inside the card`);
            assert.ok(geometry.wrapper.right <= geometry.card.right + LAYOUT_EPSILON, `${at}: the ${scope} wrapper ends inside the card`);
            const tops = geometry.items.map((one) => Math.round(one.box.top));
            assert.equal(new Set(tops).size, 1, `${at}: the ${scope} groups share one row`);
            const minimumGap = tokens.lengths["--space-2"]!;
            for (let index = 0; index < geometry.items.length; index += 1) {
              const group = geometry.items[index]!;
              assert.ok(group.figure.bottom <= group.caption.top + LAYOUT_EPSILON, `${at}: group ${index} stacks its figure over its caption`);
              assert.ok(group.figure.height > 0 && group.caption.height > 0, `${at}: group ${index} draws its figure and caption`);
              const captions = new Set(group.fragments.map((one) => Math.round(one.top)));
              assert.equal(captions.size, 1, `${at}: group ${index} keeps its caption on one line`);
              for (const fragment of group.fragments) {
                assert.ok(fragment.left >= group.box.left - LAYOUT_EPSILON && fragment.right <= group.box.right + LAYOUT_EPSILON,
                  `${at}: group ${index} keeps its whole caption inside its track`);
              }
              assert.ok(group.box.left >= geometry.list.left - LAYOUT_EPSILON && group.box.right <= geometry.list.right + LAYOUT_EPSILON,
                `${at}: group ${index} stays inside the tally`);
              if (index > 0) {
                const previous = geometry.items[index - 1]!;
                assert.ok(group.box.left - previous.box.right >= minimumGap - LAYOUT_EPSILON,
                  `${at}: group ${index} keeps at least the ${minimumGap} px gap (${(group.box.left - previous.box.right).toFixed(2)})`);
              }
            }
            const words = geometry.items.map((one) => one.captionText);
            assert.deepEqual(words, ["Open", "In progress", "Waiting", "Done"], `${at}: the ${scope} captions stay complete and in workflow order`);
          });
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
    // figure-over-caption groups, each caption whole and each group clear of
    // the caption before it, all inside the room the active client card leaves
    // at the phone width. Restoring an inset the card gave up — the old
    // engagement row's 16 px side padding or the card's own — takes that room
    // away and pushes a caption out of its track.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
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
      for (const theme of THEMES) {
        const at = `project ${theme} ${PHONE}`;
        await browserFixture.withPage({ origin: server.origin, path }, { width: PHONE, theme }, async (view) => {
          const tokens = await computedTokens(view, ["--space-2"]);
          const list = view.locator('[data-project-row] [data-count-scope="project"]').first();
          assert.equal(await list.count(), 1, `${at}: the project prints its own tally`);
          const geometry = await list.evaluate((element) => {
            const boxOf = (rect: DOMRect) => ({
              left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
            });
            const card = element.closest("[data-project-row]")!;
            const cardStyle = getComputedStyle(card);
            const cardRect = card.getBoundingClientRect();
            const items = Array.from(element.children)
              .filter((child) => child.tagName === "LI")
              .map((item) => {
                const badge = item.querySelector("[data-tone]")!;
                const fragments: ReturnType<typeof boxOf>[] = [];
                const walker = document.createTreeWalker(badge, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                  if ((node.textContent ?? "").trim() === "") continue;
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  for (const rect of Array.from(range.getClientRects())) {
                    if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
                  }
                }
                return {
                  box: boxOf(item.getBoundingClientRect()),
                  caption: boxOf(badge.getBoundingClientRect()),
                  fragments,
                  captionText: (badge.textContent ?? "").trim(),
                };
              });
            return {
              list: boxOf(element.getBoundingClientRect()),
              card: boxOf(cardRect),
              content: {
                left: cardRect.left + parseFloat(cardStyle.paddingLeft) + parseFloat(cardStyle.borderLeftWidth),
                right: cardRect.right - parseFloat(cardStyle.paddingRight) - parseFloat(cardStyle.borderRightWidth),
              },
              items,
            };
          });
          const tracks = await restingStyle(view, list, ["grid-template-columns", "column-gap"]);
          const resolved = tracks["grid-template-columns"]!.trim().split(/\s+/).map((one) => computedPixel(one, `${at} track`));
          assert.equal(resolved.length, 4, `${at}: the project tally resolves four tracks (${tracks["grid-template-columns"]})`);
          const gap = computedPixel(tracks["column-gap"]!, `${at} column gap`);
          assert.ok(gap >= tokens.lengths["--space-2"]! - LAYOUT_EPSILON,
            `${at}: the four columns keep at least the ${tokens.lengths["--space-2"]} px gap, not ${gap} px`);
          assert.equal(geometry.items.length, 4, `${at}: the project tally holds four groups`);
          assert.ok(geometry.list.left >= geometry.content.left - LAYOUT_EPSILON,
            `${at}: the tally starts inside the card's content edge`);
          assert.ok(geometry.list.right <= geometry.content.right + LAYOUT_EPSILON,
            `${at}: the tally ends inside the card's content edge`);
          for (let index = 0; index < geometry.items.length; index += 1) {
            const group = geometry.items[index]!;
            assert.ok(group.caption.height > 0 && group.fragments.length > 0, `${at}: group ${index} draws its caption`);
            const lines = new Set(group.fragments.map((one) => Math.round(one.top)));
            assert.equal(lines.size, 1, `${at}: group ${index} keeps its caption on one line`);
            assert.ok(group.captionText !== "", `${at}: group ${index} prints its caption`);
            for (const fragment of group.fragments) {
              assert.ok(fragment.left >= group.box.left - LAYOUT_EPSILON && fragment.right <= group.box.right + LAYOUT_EPSILON,
                `${at}: group ${index} keeps its whole caption inside its track`);
            }
            if (index > 0) {
              const previous = geometry.items[index - 1]!;
              assert.ok(group.box.left - previous.box.right >= gap - LAYOUT_EPSILON,
                `${at}: group ${index} keeps the ${gap} px separation (${(group.box.left - previous.box.right).toFixed(2)})`);
              assert.ok(clears(group.fragments[0]!, previous.fragments[previous.fragments.length - 1]!),
                `${at}: group ${index}'s caption stays clear of the caption before it`);
            }
          }
          assert.deepEqual(
            geometry.items.map((one) => one.captionText),
            ["Open", "In progress", "Waiting", "Done"],
            `${at}: the four captions stay complete and in workflow order`,
          );
        });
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

      const clientPath = `/clients/${w.client.id}`;
      const engagementPath = `/engagements/${w.engagement.id}`;
      const projectPath = `/projects/${w.project.id}`;
      const clientPage = await send(server.origin, clientPath);
      assert.equal(clientPage.status, 200);
      // The client page adds the same one remembered-history controls block its
      // Work stack carries, scoped to the shared hooks, and no other local rule.
      const clientLocal = servedStyles(clientPage.body).local;
      assert.equal(clientLocal.length, 1, "the served client page adds one local history-controls block");
      assert.ok(clientLocal[0]!.includes("[data-history-switch]"), "the local block is the history controls' sheet");
      const engagementPage = await send(server.origin, engagementPath);
      assert.equal(engagementPage.status, 200);
      // The engagement page adds the same one remembered-history controls block
      // its Work families now carry, scoped to the shared hooks.
      const engagementLocal = servedStyles(engagementPage.body).local;
      assert.equal(engagementLocal.length, 1, "the served engagement page adds one local history-controls block");
      assert.ok(engagementLocal[0]!.includes("[data-history-switch]"), "the local block is the history controls' sheet");
      // The same task row is drawn by every other surface that shows a work
      // row inside this hierarchy: the engagement's own Tasks group and the
      // project's own Tasks group. The project page is read too, so the check
      // covers every page the row template reaches, not just the two routes.
      const projectPage = await send(server.origin, projectPath);
      assert.equal(projectPage.status, 200);
      // The project page adds exactly the remembered-history controls' one
      // local block, scoped to its own hooks, and no other local rule.
      const projectLocal = servedStyles(projectPage.body).local;
      assert.equal(projectLocal.length, 1, "the served project page adds one local history-controls block");
      assert.ok(projectLocal[0]!.includes("[data-history-switch]"), "the local block is the history controls' sheet");

      // The same stored task is read under Current tasks on the client profile
      // and under Work -> Project -> Tasks on the engagement and the project.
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
      const projectWork = projectRead.section("Work");
      const projectTaskRows = projectWork.rows.filter((one) => one.id === w.open.id);
      assert.equal(projectTaskRows.length, 1, "the project page draws the same task row once");
      assert.equal(projectTaskRows[0]!.title, "Draft the quarterly plan", "the project page names the same stored task");
      assert.equal(projectTaskRows[0]!.detailHref, `/tasks/${w.open.id}`);
      // The client route's own composed row is read by the client reader.
      assert.equal(currentRow!.id, w.open.id, "the client profile draws the stored task row");
      void record;
      void recordRead;

      const routes: readonly {
        readonly name: string;
        readonly path: string;
        readonly scopeSelector: string;
        readonly rowLocator: (view: BrowserPage) => Locator;
      }[] = [
        {
          name: "client profile",
          path: clientPath,
          scopeSelector: '[data-work-group="current-tasks"]',
          rowLocator: (view) => view.locator(`[data-work-group="current-tasks"] [data-row-content][data-record-id="${w.open.id}"]`),
        },
        {
          name: "engagement",
          path: engagementPath,
          scopeSelector: '[data-record-panel="Work"]',
          rowLocator: (view) => view.locator(`[data-record-panel="Work"] [data-row-content][data-record-id="${w.open.id}"]`),
        },
      ];

      for (const route of routes) {
        for (const theme of THEMES) {
          const at = `${route.name} ${theme} ${PHONE}`;
          await browserFixture.withPage({ origin: server.origin, path: route.path }, { width: PHONE, theme }, async (view) => {
            assert.equal(await view.locator(route.scopeSelector).count() > 0, true, `${at}: the route draws the task's group`);
            const row = route.rowLocator(view);
            assert.equal(await row.count(), 1, `${at}: the route draws the stored task once`);
            const geometry = await row.evaluate((element) => {
              const boxOf = (rect: DOMRect) => ({
                left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
              });
              const titleLine = element.querySelector("[data-row-title]")!;
              const factsLine = element.querySelector("[data-row-facts]")!;
              const titleAnchor = titleLine.querySelector("a:not([href$='/edit'])")!;
              const pencil = titleLine.querySelector("a[href$='/edit']")!;
              const date = factsLine.querySelector("[data-row-date]")!;
              const time = date.querySelector("time")!;
              const fragments: ReturnType<typeof boxOf>[] = [];
              const walker = document.createTreeWalker(factsLine, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                if ((node.textContent ?? "").trim() === "") continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                for (const rect of Array.from(range.getClientRects())) {
                  if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
                }
              }
              const owner = factsLine.querySelector('[data-fact="owner"]')!;
              const avatar = owner.closest("span")!.querySelector(".avatar") ?? owner.parentElement!;
              const priority = factsLine.querySelector('[data-fact="priority"]')!;
              const status = factsLine.querySelector('[data-fact="status"]')!;
              const calendar = date.querySelector("svg")!;
              const rowStyle = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              return {
                row: boxOf(rect),
                content: {
                  left: rect.left + parseFloat(rowStyle.paddingLeft),
                  right: rect.right - parseFloat(rowStyle.paddingRight),
                },
                titleLine: boxOf(titleLine.getBoundingClientRect()),
                factsLine: boxOf(factsLine.getBoundingClientRect()),
                titleAnchor: boxOf(titleAnchor.getBoundingClientRect()),
                pencil: boxOf(pencil.getBoundingClientRect()),
                owner: boxOf(owner.getBoundingClientRect()),
                avatar: boxOf(avatar.getBoundingClientRect()),
                priority: boxOf(priority.getBoundingClientRect()),
                status: boxOf(status.getBoundingClientRect()),
                date: boxOf(date.getBoundingClientRect()),
                calendar: boxOf(calendar.getBoundingClientRect()),
                time: boxOf(time.getBoundingClientRect()),
                timeText: (time.textContent ?? "").trim(),
                timeDateTime: time.getAttribute("datetime") ?? "",
                titleText: (titleAnchor.textContent ?? "").trim(),
                titleHref: titleAnchor.getAttribute("href") ?? "",
                pencilHref: pencil.getAttribute("href") ?? "",
                pencilName: (pencil.textContent ?? "").trim(),
                fragments,
              };
            });
            // The title and its pencil share the upper row.
            assert.ok(geometry.titleAnchor.bottom <= geometry.factsLine.top + LAYOUT_EPSILON,
              `${at}: the title sits above the facts line`);
            assert.ok(Math.abs(geometry.titleAnchor.top - geometry.pencil.top) <= LAYOUT_EPSILON,
              `${at}: the title and its pencil share the upper row`);
            assert.ok(geometry.titleAnchor.right <= geometry.pencil.left + LAYOUT_EPSILON,
              `${at}: the pencil rides after the title`);
            assert.ok(geometry.pencil.right <= geometry.row.right + LAYOUT_EPSILON,
              `${at}: the pencil stays inside the row`);
            // Every complete metadata fragment occupies one lower line inside
            // the row's content edges, with the calendar and its whole date
            // together at the trailing edge.
            // The fragments share one visual band: different baseline boxes (an
            // avatar cell, a badge) may start a pixel apart, so the check asks
            // that no fragment drops below the band the line occupies.
            const tops = geometry.fragments.map((one) => one.top);
            const bottoms = geometry.fragments.map((one) => one.bottom);
            const top = Math.min(...tops);
            const bottom = Math.max(...bottoms);
            assert.ok(Math.max(...tops) - top <= 4,
              `${at}: the whole metadata line stays on one line (tops ${tops.map((one) => one.toFixed(1)).join(", ")})`);
            assert.ok(Math.min(...bottoms) >= bottom - 4,
              `${at}: every metadata fragment sits in that one band`);
            for (const fragment of geometry.fragments) {
              assert.ok(fragment.left >= geometry.content.left - LAYOUT_EPSILON,
                `${at}: a metadata fragment starts inside the row's content edge`);
              assert.ok(fragment.right <= geometry.content.right + LAYOUT_EPSILON,
                `${at}: a metadata fragment ends inside the row's content edge`);
            }
            for (const part of [geometry.owner, geometry.avatar, geometry.priority, geometry.status, geometry.calendar, geometry.time, geometry.date]) {
              assert.ok(draws(part), `${at}: each metadata part is drawn`);
              assert.ok(part.left >= geometry.content.left - LAYOUT_EPSILON && part.right <= geometry.content.right + LAYOUT_EPSILON,
                `${at}: each metadata part sits inside the row's content edges`);
              assert.ok(part.top >= geometry.factsLine.top - LAYOUT_EPSILON && part.bottom <= geometry.factsLine.bottom + LAYOUT_EPSILON,
                `${at}: each metadata part stays on the facts line`);
            }
            assert.ok(geometry.calendar.right <= geometry.time.left + LAYOUT_EPSILON,
              `${at}: the calendar stands beside its date`);
            assert.ok(Math.abs(geometry.date.right - geometry.content.right) <= LAYOUT_EPSILON,
              `${at}: the date group reaches the trailing edge (${geometry.date.right.toFixed(2)} vs ${geometry.content.right.toFixed(2)})`);
            assert.equal(geometry.timeText, "Fri 15 Jan 2027", `${at}: the whole date is printed`);
            assert.equal(geometry.timeDateTime, "2027-01-15", `${at}: the stored date is kept`);
            const factsStyle = await restingStyle(view, row.locator("[data-row-facts]"), ["flex-wrap"]);
            assert.equal(factsStyle["flex-wrap"], "wrap", `${at}: the facts wrap for a longer name`);
            const dateStyle = await restingStyle(view, row.locator("[data-row-date]"), ["padding-left", "flex-wrap"]);
            assert.equal(computedPixel(dateStyle["padding-left"]!, `${at} date padding`), 0, `${at}: no extra leading padding`);
            assert.equal(dateStyle["flex-wrap"], "nowrap", `${at}: the calendar stays with the date`);
            const timeStyle = await restingStyle(view, row.locator("[data-row-date] time"), ["text-wrap"]);
            assert.equal(timeStyle["text-wrap"], "nowrap", `${at}: the year stays on the date's line`);
            assert.equal(geometry.titleText, "Draft the quarterly plan", `${at}: the linked title`);
            assert.equal(geometry.titleHref, `/tasks/${w.open.id}`, `${at}: the title destination`);
            assert.equal(geometry.pencilHref, `/tasks/${w.open.id}/edit`, `${at}: the pencil destination`);
            assert.equal(geometry.pencilName, "Edit Draft the quarterly plan", `${at}: the pencil keeps its accessible name`);
            void route;
          });
        }
      }

      // The project's own Tasks history places the same stored task's deadline
      // beneath its title: the calendar and the whole date start at the title's
      // leading edge on the second line, the urgency (absent here, because this
      // task is not due soon) would ride beside that date, and the owner,
      // priority and status share the third line with the status at the
      // trailing edge. The title, its named pencil and both destinations are
      // the same facts the other two routes check.
      for (const theme of THEMES) {
        const at = `project ${theme} ${PHONE}`;
        await browserFixture.withPage({ origin: server.origin, path: projectPath }, { width: PHONE, theme }, async (view) => {
          assert.ok(await view.locator('[data-record-panel="Work"]').count() > 0, `${at}: the project draws its Work panel`);
          const row = view.locator(`[data-record-panel="Work"] [data-row-content][data-record-id="${w.open.id}"]`);
          assert.equal(await row.count(), 1, `${at}: the project draws the stored task once`);
          const geometry = await row.evaluate((element) => {
            const boxOf = (rect: DOMRect) => ({
              left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
            });
            const fragmentsOf = (root: Element) => {
              const boxes: ReturnType<typeof boxOf>[] = [];
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                if ((node.textContent ?? "").trim() === "") continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                for (const rect of Array.from(range.getClientRects())) {
                  if (rect.width > 0 && rect.height > 0) boxes.push(boxOf(rect));
                }
              }
              return boxes;
            };
            const rect = element.getBoundingClientRect();
            const rowStyle = getComputedStyle(element);
            const titleLine = element.querySelector("[data-row-title]")!;
            const factsLine = element.querySelector("[data-row-facts]")!;
            const titleAnchor = titleLine.querySelector("a:not([href$='/edit'])")!;
            const pencil = titleLine.querySelector("a[href$='/edit']")!;
            const date = factsLine.querySelector("[data-row-date]")!;
            const time = date.querySelector("time")!;
            const owner = factsLine.querySelector('[data-fact="owner"]')!;
            const priority = factsLine.querySelector('[data-fact="priority"]')!;
            const status = factsLine.querySelector('[data-fact="status"]')!;
            const urgency = factsLine.querySelector('[data-fact="urgency"]');
            return {
              content: {
                left: rect.left + parseFloat(rowStyle.paddingLeft),
                right: rect.right - parseFloat(rowStyle.paddingRight),
              },
              titleLine: boxOf(titleLine.getBoundingClientRect()),
              titleAnchor: boxOf(titleAnchor.getBoundingClientRect()),
              pencil: boxOf(pencil.getBoundingClientRect()),
              date: boxOf(date.getBoundingClientRect()),
              calendar: boxOf(date.querySelector("svg")!.getBoundingClientRect()),
              time: boxOf(time.getBoundingClientRect()),
              timeText: (time.textContent ?? "").trim(),
              timeDateTime: time.getAttribute("datetime") ?? "",
              timeFragments: fragmentsOf(time),
              owner: boxOf(owner.getBoundingClientRect()),
              ownerText: (owner.textContent ?? "").trim(),
              ownerInitials: (owner.parentElement!.querySelector(".avatar")?.textContent ?? "").trim(),
              priority: boxOf(priority.getBoundingClientRect()),
              priorityText: (priority.textContent ?? "").trim(),
              status: boxOf(status.getBoundingClientRect()),
              statusText: (status.textContent ?? "").trim(),
              urgency: urgency === null ? null : boxOf(urgency.getBoundingClientRect()),
              titleText: (titleAnchor.textContent ?? "").trim(),
              titleHref: titleAnchor.getAttribute("href") ?? "",
              pencilHref: pencil.getAttribute("href") ?? "",
              pencilName: (pencil.textContent ?? "").trim(),
            };
          });
          // First line: the title and its named pencil, then the deadline
          // directly beneath them at the same leading edge.
          assert.ok(geometry.titleAnchor.bottom <= geometry.date.top + LAYOUT_EPSILON,
            `${at}: the title sits above the date`);
          const pencilCentre = (geometry.pencil.top + geometry.pencil.bottom) / 2;
          assert.ok(pencilCentre >= geometry.titleAnchor.top - LAYOUT_EPSILON &&
            pencilCentre <= geometry.titleAnchor.bottom + LAYOUT_EPSILON,
            `${at}: the title and its pencil share the upper row`);
          assert.ok(geometry.titleAnchor.right <= geometry.pencil.left + LAYOUT_EPSILON,
            `${at}: the pencil rides after the title`);
          assert.ok(geometry.pencil.right <= geometry.content.right + LAYOUT_EPSILON,
            `${at}: the pencil stays inside the row`);
          assert.ok(Math.abs(geometry.calendar.left - geometry.titleAnchor.left) <= LAYOUT_EPSILON,
            `${at}: the calendar starts at the title's leading edge (${geometry.calendar.left.toFixed(2)} vs ${geometry.titleAnchor.left.toFixed(2)})`);
          assert.ok(Math.abs(geometry.date.left - geometry.calendar.left) <= LAYOUT_EPSILON,
            `${at}: the date starts at the calendar's leading edge`);
          assert.ok(geometry.calendar.right <= geometry.time.left + LAYOUT_EPSILON,
            `${at}: the calendar stands beside its date`);
          assert.ok(Math.abs(geometry.time.top - geometry.calendar.top) <= 4,
            `${at}: the calendar and the date share one line`);
          assert.equal(geometry.timeFragments.length, 1, `${at}: the date stays on one line`);
          assert.equal(geometry.timeText, "Fri 15 Jan 2027", `${at}: the whole date is printed`);
          assert.equal(geometry.timeDateTime, "2027-01-15", `${at}: the stored date is kept`);
          assert.equal(geometry.urgency, null, `${at}: a task due beyond the horizon shows no urgency`);
          // Third line: the owner with initials, the priority and the status
          // share the line beneath the date, the status at the trailing edge.
          for (const part of [geometry.owner, geometry.priority, geometry.status]) {
            assert.equal(draws(part), true, `${at}: each metadata part is drawn`);
            assert.ok(part.top >= geometry.date.bottom - LAYOUT_EPSILON,
              `${at}: each metadata part sits beneath the date`);
            assert.ok(part.left >= geometry.content.left - LAYOUT_EPSILON &&
              part.right <= geometry.content.right + LAYOUT_EPSILON,
              `${at}: each metadata part sits inside the row's content edges`);
          }
          const tops = [geometry.owner.top, geometry.priority.top, geometry.status.top];
          assert.ok(Math.max(...tops) - Math.min(...tops) <= 4,
            `${at}: the owner, priority and status share one line (tops ${tops.map((one) => one.toFixed(1)).join(", ")})`);
          assert.equal(geometry.ownerText, "Sam Rivera", `${at}: the whole owner name is printed`);
          assert.equal(geometry.ownerInitials, "SR", `${at}: the owner's initials ride the same fact`);
          assert.ok(geometry.priorityText.includes("Low"), `${at}: the priority word is printed`);
          assert.equal(geometry.statusText, "Open", `${at}: the status word is printed`);
          assert.ok(Math.abs(geometry.status.right - geometry.content.right) <= LAYOUT_EPSILON,
            `${at}: the status takes the trailing edge of the facts (${geometry.status.right.toFixed(2)} vs ${geometry.content.right.toFixed(2)})`);
          assert.equal(geometry.titleText, "Draft the quarterly plan", `${at}: the linked title`);
          assert.equal(geometry.titleHref, `/tasks/${w.open.id}`, `${at}: the title destination`);
          assert.equal(geometry.pencilHref, `/tasks/${w.open.id}/edit`, `${at}: the pencil destination`);
          assert.equal(geometry.pencilName, "Edit Draft the quarterly plan", `${at}: the pencil keeps its accessible name`);
        });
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
              const linked = observations.sheets.filter((sheet) => sheet.path === sharedHref);
              assert.equal(linked.length, 1, `${where}: the page applies its one shared stylesheet from ${sharedHref}`);
              assert.equal(linked[0]!.origin, new URL(server.origin).origin, `${where}: the shared sheet is same-origin`);
              assert.ok(linked[0]!.rules > 0, `${where}: the shared sheet carries rules`);
              const local = observations.sheets.filter((sheet) => sheet.path === "");
              assert.equal(local.length, 1, `${where}: the page adds one inline history-controls block`);
              assert.ok(local[0]!.rules > 0, `${where}: the inline block carries rules`);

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
        longRead.sections.filter((one) => !one.nested).map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
        "the long Background state reads Profile, Engagements, Current tasks, Work items, Meetings, Decisions, management",
      );
      // The Work items card renders at its zero counts, the Decisions card sits
      // beneath Meetings carrying the one Add work item beside the open
      // decisions the mockup draws, and the Work stack holds its two cards.
      assert.deepEqual(longRead.jumpTargetTitles("#work"), ["Current tasks", "Work items"]);
      assert.deepEqual(longRead.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"]);
      assert.equal(longRead.section("decisions")?.title, "Decisions");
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
        read.sections.filter((one) => !one.nested).map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
        "the four-engagement state keeps the same panel sequence",
      );
      assert.deepEqual(read.jumpTargetTitles("#profile"), ["Profile"], "Profile lands on Profile");
      assert.deepEqual(read.jumpTargetTitles("#work"), ["Current tasks", "Work items"], "Work lands on its two cards");
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Meetings lands on Meetings then Decisions");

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

      // Separate jump destinations: Work leads with Current tasks and its Work
      // items card follows; Meetings lands on Meetings and its closing
      // Decisions card.
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Meetings lands on Meetings then Decisions");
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
    // The tile is read the way a browser paints it: its computed fill and ink,
    // checked as a WCAG contrast ratio against the banner it actually sits on,
    // in both themes. The banner keeps its navy ground in either theme, so the
    // check fails when the tile takes the base information fill — in the dark
    // theme that fill sinks into the banner and the whole tile disappears — and
    // passes with the client-only palette pair the banner's ground needs.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const tile = read.page.within(read.header!.element, "data-fact").find((one) => attrOf(one, "data-fact") === "initials");
      assert.ok(tile !== undefined, "the hero carries the initials tile");
      assert.equal(visibleText(tile!), "NA", "the tile spells the stored name's initials");
      for (const theme of THEMES) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 1366, theme }, async (view) => {
          const tokens = await computedTokens(view, [
            "--client-initial-bg",
            "--client-initial-text",
            "--info-bg",
            "--info-text",
          ]);
          const banner = await restingStyle(view, view.locator("[data-client-header]"), ["background-color"]);
          const bannerFill = banner["background-color"]!;
          assert.ok(isPaintedColor(bannerFill), `${theme}: the banner paints a colour (${describeColor(bannerFill)})`);
          const tileStyle = await restingStyle(view, view.locator("[data-fact=initials]"), ["background-color", "color"]);
          const fill = tileStyle["background-color"]!;
          const ink = tileStyle["color"]!;
          assert.ok(isPaintedColor(fill), `${theme}: the tile keeps its own fill (${describeColor(fill)})`);
          assert.ok(isPaintedColor(ink), `${theme}: the tile keeps its own ink (${describeColor(ink)})`);
          // The tile stands visibly apart from the banner it sits on.
          assert.ok(
            computedContrast(fill, bannerFill) >= 3,
            `${theme}: the initials tile stands apart from the banner (got ${computedContrast(fill, bannerFill).toFixed(2)}:1)`,
          );
          assert.ok(!sameComputedColor(fill, bannerFill), `${theme}: the tile does not disappear into the banner`);
          // Its letters stay readable on its own fill.
          assert.ok(
            computedContrast(ink, fill) >= 4.5,
            `${theme}: the initials letters are readable on their tile (got ${computedContrast(ink, fill).toFixed(2)}:1)`,
          );
          // The semantic information colours stay untouched by the client pair,
          // and in the dark theme they are exactly what the check above would
          // reject: the base information fill sinks into the banner. So the
          // tile's contrast is a real regression — undoing the client palette
          // fails it.
          const baseFill = tokens.colors["--info-bg"]!;
          const baseInk = tokens.colors["--info-text"]!;
          assert.ok(!sameComputedColor(tokens.colors["--client-initial-bg"]!, baseFill),
            `${theme}: the tile fill is not the shared information fill`);
          assert.ok(!sameComputedColor(tokens.colors["--client-initial-text"]!, baseInk),
            `${theme}: the tile ink is not the shared information ink`);
          if (theme === "dark") {
            assert.ok(
              computedContrast(baseFill, bannerFill) < 3,
              `dark: the base information fill would sink into the banner (got ${computedContrast(baseFill, bannerFill).toFixed(2)}:1)`,
            );
            assert.ok(
              computedContrast(baseInk, baseFill) >= 4.5,
              "dark: the base pair was readable on itself, so only the pair's ground was wrong",
            );
          }
        });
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

      // The whole top-level panel sequence: the populated Open blockers card
      // follows Current tasks in the left column, and the Decisions card closes
      // the right column beneath Meetings.
      assert.deepEqual(
        read.sections.filter((one) => !one.nested).map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Open blockers", "Work items", "Meetings", "Decisions", "Record management"],
        "the cards read down the page with Open blockers after Current tasks",
      );

      // The blockers card: its own icon-led card head carrying the alert glyph
      // decoratively, then the single linked row with its kind, its state and
      // its pencil.
      const blockers = read.section("open-blockers");
      assert.ok(blockers !== undefined, "the page draws its Open blockers card");
      assert.equal(blockers!.title, "Open blockers");
      const workItemsCard = read.section("work-items");
      assert.ok(workItemsCard !== undefined, "the Work items card is drawn");
      assert.ok(!blockers!.nested, "Open blockers is a card of its own, never a nested band");
      const blockerHead = read.page
        .descendants(blockers!.element)
        .find((element) => attrOf(element, "class") === "panelhead");
      assert.ok(blockerHead !== undefined, "the card opens on its own panel header");
      const blockerIcon = read.page.descendants(blockerHead).find((one) => attrOf(one, "class") === "head-icon");
      assert.ok(blockerIcon !== undefined, "the card head carries one icon tile");
      assert.ok(blockerIcon!.outer.includes(icon("alert")), "the head draws the shared alert glyph");
      const glyph = read.page.descendants(blockerIcon).find((one) => one.tag === "svg");
      assert.equal(attrOf(glyph, "aria-hidden"), "true", "the heading's glyph is decorative");
      assert.deepEqual(blockers!.rows.map((one) => one.id), [blocker.id], "the card holds the single open blocker");
      const row = blockers!.row(blocker.id);
      assert.ok(row !== undefined, "the blocker row is read by its stored id");
      assert.equal(row!.title, "Await finance approval", "the row links the stored title");
      assert.equal(row!.href, `/items/${blocker.id}`, "the row links its own detail");
      assert.equal(row!.kind, "Blocker", "the row names its kind");
      assert.equal(row!.status, "Open", "the row badges its open state");
      assert.equal(row!.editHref, `/items/${blocker.id}/edit`, "the row's pencil opens its edit");
      // Exactly one action offers a work item, and it lives in the Work items
      // card's header beside its counted Show closed switch.
      assert.equal(blockers!.link("Add work item"), undefined, "the blocker card carries no creation action");
      assert.equal(workItemsCard!.link("Add work item")?.href, `/new/work-item?client=${client.id}`);
      assert.equal(read.section("decisions")?.link("Add work item"), undefined, "Decisions offers no creation action");
      assert.equal(read.sections.at(-1)?.title, "Record management", "Record management closes the page");

      // The same page with no open blocker omits the panel entirely, and the
      // Work destination still begins with Current tasks.
      await server.store.updateItem(blocker.id, { state: "closed" });
      const closedPage = await send(server.origin, `/clients/${client.id}`);
      assert.equal(closedPage.status, 200);
      const closedRead = new ClientPage(closedPage.body);
      assert.equal(closedRead.section("open-blockers"), undefined, "an empty blocker card is omitted");
      assert.deepEqual(closedRead.jumpTargetTitles("#work"), ["Current tasks", "Work items"], "the Work stack keeps its two cards");
      assert.deepEqual(
        closedRead.sections.filter((one) => !one.nested).map((one) => one.title),
        ["Profile", "Engagements", "Current tasks", "Work items", "Meetings", "Decisions", "Record management"],
        "the closed blocker leaves no card behind",
      );
      assert.deepEqual(closedRead.section("work-items")?.guidance, ["No open work items."], "the Work items card states its quiet empty sentence");
      assert.equal(closedRead.section("work-items")?.link("Add work item")?.href, `/new/work-item?client=${client.id}`);
      assert.equal(closedRead.section("decisions")?.link("Add work item"), undefined);

      // The Decisions card follows the same icon-led card pattern as the
      // blockers card, beneath Meetings: its own head carries the shared
      // decision glyph decoratively and the one Add work item, with the open
      // decision listed beneath it.
      const decision = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        kind: "decision",
        title: "Pick the review format",
        state: "open",
      });
      const decisionsPage = await send(server.origin, `/clients/${client.id}`);
      assert.equal(decisionsPage.status, 200);
      const decisionsRead = new ClientPage(decisionsPage.body);
      const decisionsCard = decisionsRead.section("decisions");
      assert.ok(decisionsCard !== undefined, "the page draws its Decisions card");
      assert.equal(decisionsCard!.title, "Decisions");
      assert.deepEqual(decisionsRead.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"], "Decisions closes the Meetings destination");
      assert.equal(decisionsCard!.link("Add work item"), undefined, "Decisions offers no creation action");
      const decisionHead = decisionsRead.page
        .descendants(decisionsCard!.element)
        .find((element) => attrOf(element, "class") === "panelhead");
      assert.ok(decisionHead !== undefined, "the card opens on its own panel header");
      const decisionIcon = decisionsRead.page.descendants(decisionHead).find((one) => attrOf(one, "class") === "head-icon");
      assert.ok(decisionIcon !== undefined, "the card head carries one icon tile");
      assert.ok(decisionIcon!.outer.includes(icon("decision")), "the head draws the shared decision glyph");
      const decisionGlyph = decisionsRead.page.descendants(decisionIcon).find((one) => one.tag === "svg");
      assert.equal(attrOf(decisionGlyph, "aria-hidden"), "true", "the head's glyph is decorative");
      assert.deepEqual(decisionsCard!.rows.map((one) => one.id), [decision.id], "the card holds the one open decision");
    } finally {
      await server.close();
    }
  });
});

describe("client page: the Profile rate row and its editor", () => {
  it("D1 and D2: edits, zeroes and clears the rate from the Profile card, over the real disclosure", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Birch Studio", contacts: "Mira" });
      const path = `/clients/${client.id}`;

      // D1: the initial unset state, then 120 through the native disclosure.
      const before = new ClientPage((await send(server.origin, path)).body);
      assert.equal(before.profileRate?.label, "Hourly rate");
      assert.equal(before.profileRate?.value, "Not set");
      assert.equal(before.profileRate?.state, "unset");
      assert.deepEqual(before.profile.map((fact) => fact.label), ["Contacts"]);
      assert.equal(before.profileRate?.leadsFacts, true);

      await browserFixture.withPage(
        { origin: server.origin, path },
        { width: 1366, theme: "light" },
        async (view) => {
          const row = view.locator("[data-profile-rate]");
          assert.equal(await row.count(), 1, "the Profile card draws one rate row");
          const summary = row.locator("summary").first();
          assert.equal(await summary.count(), 1, "the rate row is a native disclosure");
          const details = row.locator("details").first();
          assert.equal(await details.evaluate((element) => (element as HTMLDetailsElement).open), false,
            "the editor starts closed");
          assert.equal((await row.getByText("Edit rate", { exact: true }).count()), 1,
            "the closed disclosure names Edit rate");
          assert.equal(await row.locator('[data-rate-form]').isVisible(), false,
            "the closed disclosure hides the editor form");

          // Cancel is the disclosure toggle itself: opening and closing it sends no POST.
          const requests: string[] = [];
          view.on("request", (request) => {
            if (request.method() === "POST") requests.push(request.url());
          });
          await summary.click();
          assert.equal(await details.evaluate((element) => (element as HTMLDetailsElement).open), true,
            "opening the disclosure opens the editor");
          assert.equal(await row.locator(".edit-cancel").isVisible(), true,
            "the open disclosure switches the action to Cancel");
          await summary.click();
          assert.equal(await details.evaluate((element) => (element as HTMLDetailsElement).open), false,
            "Cancel closes the editor natively");
          assert.deepEqual(requests, [], "closing the disclosure sends no request");

          // Enter 120 and Save rate: the form posts only id and hourlyRate, and
          // the redirect lands back on the client with $120.00.
          await summary.click();
          const input = row.locator("input[name=hourlyRate]");
          assert.equal(await input.count(), 1, "the editor offers one hourlyRate control");
          assert.equal(await input.getAttribute("inputmode"), "decimal");
          assert.equal(await input.inputValue(), "", "an unset rate starts blank");
          await input.fill("120");
          const submitted: string[] = [];
          view.once("request", (request) => {
            if (request.method() === "POST") submitted.push(request.postData() ?? "");
          });
          await Promise.all([
            view.waitForLoadState("load"),
            row.locator('button[type=submit]').click(),
          ]);
          assert.equal(submitted.length, 1, "Save rate posts one request");
          const fields = [...new URLSearchParams(submitted[0]!).keys()].sort();
          assert.deepEqual(fields, ["hourlyRate", "id"], "the rate form submits only id and hourlyRate");
          assert.ok(new URL(view.url()).pathname === path, "the redirect returns to the client page");
          assert.equal(new ClientPage(await view.content()).profileRate?.value, "$120.00");
          assert.equal(server.store.snapshot().clients[0]!.hourlyRate, 120);
        },
      );

      // Reloading the page reads the stored rate as the leading Profile value.
      const afterSave = new ClientPage((await send(server.origin, path)).body);
      assert.equal(afterSave.profileRate?.value, "$120.00");
      assert.equal(afterSave.profileRate?.state, "set");
      assert.deepEqual(afterSave.profile.map((fact) => fact.label), ["Contacts"]);

      // One engagement without its own rate and a confirmed 60-minute entry
      // priced at the client's 120: the evidence the zero and blank edits keep.
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      const entry = await server.store.createTimeEntry({
        engagementId: engagement.id,
        date: "2026-12-18",
        minutes: 60,
        kind: "research",
        description: "Site visit",
        state: "confirmed",
      });
      assert.equal(entry.amount, 120, "the one-hour entry inherits the client rate of 120");

      // D2 through the real disclosure: zero shows $0.00 and blank shows Not set,
      // with Contacts retained and the original entry's amount still 120.
      await browserFixture.withPage(
        { origin: server.origin, path },
        { width: 1366, theme: "light" },
        async (view) => {
          const row = () => view.locator("[data-profile-rate]");
          const saveRate = async (value: string): Promise<void> => {
            const details = row().locator("details").first();
            const open = await details.evaluate((element) => (element as HTMLDetailsElement).open);
            if (!open) await row().locator("summary").first().click();
            await row().locator("input[name=hourlyRate]").fill(value);
            await Promise.all([view.waitForLoadState("load"), row().locator("button[type=submit]").click()]);
          };
          await saveRate("0");
          const zeroPage = new ClientPage(await view.content());
          assert.equal(zeroPage.profileRate?.value, "$0.00", "zero saves as $0.00");
          assert.equal(zeroPage.profileRate?.state, "set");
          assert.deepEqual(zeroPage.profile.map((fact) => [fact.label, fact.value]), [["Contacts", "Mira"]],
            "saving zero keeps the contacts");
          assert.equal(
            server.store.snapshot().timeEntries?.find((one) => one.id === entry.id)?.amount,
            120,
            "the one-hour entry keeps its amount after saving zero",
          );
          await saveRate("");
          const clearedPage = new ClientPage(await view.content());
          assert.equal(clearedPage.profileRate?.value, "Not set", "clearing the field shows Not set");
          assert.equal(clearedPage.profileRate?.state, "unset");
          assert.deepEqual(clearedPage.profile.map((fact) => [fact.label, fact.value]), [["Contacts", "Mira"]],
            "clearing the rate keeps the contacts");
          assert.equal(
            server.store.snapshot().timeEntries?.find((one) => one.id === entry.id)?.amount,
            120,
            "the one-hour entry keeps its amount after clearing the rate",
          );
        },
      );

      // D2 over the direct edit path as well.
      const zero = await post(server.origin, `/clients/${client.id}/edit`, {
        id: client.id,
        hourlyRate: "0",
      });
      assert.equal(zero.status, 303);
      assert.equal(zero.location, path);
      assert.equal(new ClientPage((await send(server.origin, path)).body).profileRate?.value, "$0.00");
      const cleared = await post(server.origin, `/clients/${client.id}/edit`, {
        id: client.id,
        hourlyRate: "",
      });
      assert.equal(cleared.status, 303);
      const clearedPage = new ClientPage((await send(server.origin, path)).body);
      assert.equal(clearedPage.profileRate?.value, "Not set");
      assert.equal(clearedPage.profileRate?.state, "unset");
      assert.deepEqual(clearedPage.profile.map((fact) => [fact.label, fact.value]), [["Contacts", "Mira"]]);
      assert.equal(server.store.snapshot().clients[0]!.hourlyRate, undefined);

      // An invalid amount keeps the attempted rate and stored fields on the
      // full 400 correction form; correcting through that form saves the rate.
      const refused = await post(server.origin, `/clients/${client.id}/edit`, {
        id: client.id,
        hourlyRate: "12.345",
      });
      assert.equal(refused.status, 400, "a malformed rate is refused");
      const correction = readForm(refused.body);
      assert.equal(correction.action, `/clients/${client.id}/edit`);
      assert.equal(correction.value("hourlyRate"), "12.345", "the attempted rate is retained");
      assert.equal(correction.value("contacts"), "Mira", "the stored fields are retained");
      const corrected = await post(server.origin, `/clients/${client.id}/edit`, {
        ...correction.values,
        hourlyRate: "120",
      });
      assert.equal(corrected.status, 303);
      assert.equal(new ClientPage((await send(server.origin, path)).body).profileRate?.value, "$120.00");

      // A rate-only edit preserves the unrelated fields and the archive state.
      await server.store.setArchived("client", client.id, true);
      const rateOnly = await post(server.origin, `/clients/${client.id}/edit`, {
        id: client.id,
        hourlyRate: "130",
      });
      assert.equal(rateOnly.status, 303);
      const archived = server.store.snapshot().clients[0]!;
      assert.equal(archived.hourlyRate, 130);
      assert.equal(archived.contacts, "Mira", "the rate-only edit keeps the other fields");
      assert.equal(archived.archived, true, "the rate-only edit keeps the archive state");
    } finally {
      await server.close();
    }
  });

  it("D1: the saved rate is read as the first Profile value after reopening the workspace", async () => {
    const workspace = tempDir();
    let server = await running(undefined, workspace);
    try {
      const client = await server.store.createClient({ name: "Birch Studio" });
      const path = `/clients/${client.id}`;

      // An empty text profile still leads Profile with the unset Hourly rate row.
      const before = new ClientPage((await send(server.origin, path)).body);
      assert.equal(before.profileRate?.label, "Hourly rate");
      assert.equal(before.profileRate?.value, "Not set");
      assert.equal(before.profileRate?.state, "unset");
      assert.equal(before.profileRate?.leadsFacts, true);
      assert.equal(before.profileRate?.leadsFacts, true);
      assert.deepEqual(before.profile, [], "a name-only client has no text profile");

      // Enter 120 through the native disclosure and Save rate.
      await browserFixture.withPage(
        { origin: server.origin, path },
        { width: 1366, theme: "light" },
        async (view) => {
          const row = view.locator("[data-profile-rate]");
          await row.locator("summary").first().click();
          await row.locator("input[name=hourlyRate]").fill("120");
          await Promise.all([view.waitForLoadState("load"), row.locator("button[type=submit]").click()]);
          assert.ok(new URL(view.url()).pathname === path, "the redirect returns to the client page");
          const saved = new ClientPage(await view.content());
          assert.equal(saved.profileRate?.value, "$120.00");
          assert.equal(saved.profileRate?.value, "$120.00");
          assert.equal(saved.profileRate?.leadsFacts, true);
        },
      );
    } finally {
      // Close both the server and the store before reopening the directory.
      await server.close();
    }
    server = await running(undefined, workspace);
    try {
      const fresh = await send(server.origin, "/clients/client-1");
      assert.equal(fresh.status, 200);
      const reopened = new ClientPage(fresh.body);
      assert.equal(reopened.profileRate?.value, "$120.00", "the first GET after restart reads $120.00");
      assert.equal(reopened.profileRate?.state, "set");
      assert.equal(reopened.profileRate?.leadsFacts, true);
      assert.deepEqual(reopened.profile, [], "the text profile is still empty");
    } finally {
      await server.close();
    }
  });
});
