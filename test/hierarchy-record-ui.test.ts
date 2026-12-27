/**
 * The hierarchy pages read as the operator reads them: over ordinary loopback
 * HTTP, from the pages the application registers itself.
 *
 * Every assertion is made against the rendered document, never against a
 * helper's internals: the Clients collection is one leading `Add client`
 * followed by visible clients (or the exact empty sentence), and each detail
 * page opens on its `.summary` and then shows its own direct sections in order.
 * Creation paths are checked by following the links each list renders, so a
 * list whose action points at the wrong scope fails here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { statusBadge } from "../src/ui-values.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { ClientPage } from "./client-page.ts";
import { FormPage, readChooser, readForm } from "./form-page.ts";
import { readRecord } from "./record-page.ts";
import { readScopedHistorySwitch } from "./history-page.ts";
import type { PageElement } from "./page-reader.ts";
import { attrOf, glyphIn, graphicsAround, Page, visibleText } from "./page-reader.ts";
import {
  accumulatedInlineEdges,
  browserStyles,
  computedStyle,
  computedPixel,
  computedTokens,
  observePair,
  presentationsDistinct,
  recognisableAction,
  renderedBox,
  restingStyle,
  sameComputedColor,
  visitedPresentation,
  type BrowserFixture,
  livePresentation,
  titleTokens,
  presentationReadsAsTitle,
  swapLinkAndVisited,
  type BrowserPage,
  type Presentation,
  type Theme,
} from "./browser-styles.ts";
import type { Locator } from "playwright-core";
import type { ClientRow } from "./client-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture = browserStyles();

/** The two widths and themes every rendered comparison is made at. */
const WIDTHS = [390, 1366] as const;
const THEMES: readonly Theme[] = ["light", "dark"];

/**
 * Make the browser send these remembered history choices on its next document
 * request and reload the open page, so the revealed rows are in the live
 * document exactly as a returning reader meets them.
 */
async function rememberHistory(
  view: BrowserPage,
  origin: string,
  choices: readonly (readonly [string, string])[],
): Promise<void> {
  await view.context().addCookies(
    choices.map(([name, value]) => ({ name, value, url: origin })),
  );
  await view.reload();
}

/** Run one observation at each width and theme with no remembered history. */
async function atEachViewport<T>(
  origin: string,
  path: string,
  run: (view: BrowserPage, width: number, theme: Theme, at: string) => Promise<T>,
): Promise<void> {
  await atEachViewportWith(origin, path, [], run);
}

async function atEachViewportWith<T>(
  origin: string,
  path: string,
  history: readonly (readonly [string, string])[],
  run: (view: BrowserPage, width: number, theme: Theme, at: string) => Promise<T>,
): Promise<void> {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      await browserFixture.withPage({ origin, path }, { width, theme }, async (view) => {
        if (history.length > 0) await rememberHistory(view, origin, history);
        await run(view, width, theme, `${width}/${theme}`);
      });
    }
  }
}

/** One record row's linked title in the live document, scoped by its stored id. */
function rowTitle(view: BrowserPage, recordId: string) {
  return view.locator(`[data-row-content][data-record-id="${recordId}"] a`).first();
}

/** One record row's pencil edit control, scoped by its stored id. */
function rowEdit(view: BrowserPage, recordId: string) {
  return view
    .locator(`[data-row-content][data-record-id="${recordId}"] a[href$="/edit"]`)
    .first();
}

/** One panel's own header group by the heading it shows. */
function panelHead(view: BrowserPage, heading: string) {
  return view
    .locator("section[data-record-panel]")
    .filter({ has: view.locator(`:scope > [data-panel-head] > h2`, { hasText: heading }) })
    .first();
}

/** One record panel by the heading it carries. */
function recordPanel(view: BrowserPage, heading: string) {
  return view.locator(`section[data-record-panel="${heading}"]`);
}

/** A panel's own chords: the first link inside any named container. */
function firstLink(scope: Locator) {
  return scope.locator("a").first();
}
/** The tolerance, in CSS pixels, that fractional layout rounding may spend. */
const LAYOUT_EPSILON = 0.5;

/** Read each named anchor's presentation after a visit on one disposable page. */
async function visitedOf(
  origin: string,
  path: string,
  width: number,
  theme: Theme,
  named: readonly (readonly [string, (view: BrowserPage) => Locator])[],
): Promise<Record<string, Presentation>> {
  return await browserFixture.withPage({ origin, path }, { width, theme }, async (page) => {
    await swapLinkAndVisited(page);
    const out: Record<string, Presentation> = {};
    for (const [name, locate] of named) {
      out[name] = await livePresentation(locate(page), `${name} visited`);
    }
    return out;
  });
}

/** Assert two accumulated inline edges agree within fractional layout rounding. */
function assertEdgesEqual(
  actual: { readonly start: number; readonly end: number },
  expected: { readonly start: number; readonly end: number },
  what: string,
): void {
  assert.ok(
    Math.abs(actual.start - expected.start) <= LAYOUT_EPSILON &&
      Math.abs(actual.end - expected.end) <= LAYOUT_EPSILON,
    `${what}: starts and ends at the same content edge (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`,
  );
}

/** One rendered tally column as a person meets it: its words, tone, cell, figure and caption. */
interface TallyCellReading {
  readonly value: string;
  readonly label: string;
  readonly tone: string;
  readonly box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly figure: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly caption: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly fragments: readonly { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }[];
  readonly overflow: { readonly scrollWidth: number; readonly clientWidth: number };
}

/**
 * Measure one rendered tally list's four columns from Chromium's own geometry:
 * each cell's stored value, written caption and tone, the cell's, figure's and
 * caption's rectangles, every nonempty caption text fragment and whether the
 * list overflows itself horizontally. Only data attributes and rendered text
 * are read, so no class name, style string or markup shape is pinned.
 */
async function measureTallyList(list: Locator, what: string): Promise<readonly TallyCellReading[]> {
  const cells = await list.evaluate((element) => {
    const rect = (box: DOMRect | DOMRectReadOnly) => ({
      left: box.left, top: box.top, right: box.right, bottom: box.bottom,
    });
    const items = Array.from(element.children).filter((child) => child.tagName.toLowerCase() === "li");
    return items.map((cell) => {
      const figure = cell.querySelector("strong");
      const caption = cell.querySelector("[data-tone]");
      if (figure === null || caption === null) throw new Error("the tally cell draws its number and caption");
      const fragments: { left: number; top: number; right: number; bottom: number }[] = [];
      const walker = document.createTreeWalker(caption, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const one of Array.from(range.getClientRects())) {
          if (one.width > 0 && one.height > 0) fragments.push(rect(one));
        }
      }
      return {
        value: cell.getAttribute("data-value") ?? "",
        label: (caption.textContent ?? "").trim(),
        tone: caption.getAttribute("data-tone") ?? "",
        box: rect(cell.getBoundingClientRect()),
        figure: rect(figure.getBoundingClientRect()),
        caption: rect(caption.getBoundingClientRect()),
        fragments,
        overflow: { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth },
      };
    });
  });
  assert.equal(cells.length, 4, `${what}: the tally draws its four cells`);
  return cells;
}

/** One caption's written words as Chromium wraps them when its column narrows. */
interface TallyCaptionWrap {
  readonly label: string;
  readonly box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly figure: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly caption: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly words: readonly {
    readonly text: string;
    readonly boxes: readonly { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }[];
  }[];
  readonly lines: number;
}

/**
 * Narrow one rendered tally list just past its longest caption word, so a
 * two-word caption can no longer stay on one line and the list has to wrap it
 * inside its own equal columns. Nothing but the list's own width changes: its
 * tracks, its gutters and its captions are the page's own rules, and the
 * disposable page that carries the narrower width is closed by its caller.
 */
async function squeezeTally(list: Locator, what: string): Promise<void> {
  const width = await list.evaluate((element) => {
    const style = getComputedStyle(element);
    const px = (value: string): number => Number.parseFloat(value) || 0;
    const gap = px(style.columnGap);
    const inset = px(style.paddingLeft) + px(style.paddingRight);
    const cells = Array.from(element.children).filter((child) => child.tagName.toLowerCase() === "li");
    let widest = 0;
    for (const cell of cells) {
      const caption = cell.querySelector("[data-tone]");
      if (caption === null) throw new Error("the tally cell draws its caption");
      const walker = document.createTreeWalker(caption, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        for (const match of text.matchAll(/\S+/g)) {
          const at = match.index ?? 0;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + match[0].length);
          for (const rect of Array.from(range.getClientRects())) {
            if (rect.width > widest) widest = rect.width;
          }
        }
      }
    }
    // Each of the four equal tracks just clears its widest written word and
    // the status dot before the first one: no word has to break, yet the two
    // words of `In progress` cannot share a line.
    const track = Math.ceil(widest) + 12;
    const host = element as HTMLElement;
    host.style.maxWidth = "none";
    host.style.width = `${track * cells.length + gap * (cells.length - 1) + inset}px`;
    return host.getBoundingClientRect().width;
  });
  assert.ok(width > 0, `${what}: the narrowed tally keeps a positive width`);
}

/**
 * Read every caption of a narrowed tally list word by word: each written word's
 * own rectangles (a word split across lines yields one per line), the number of
 * lines the caption now occupies, and where its cell, figure and caption stand.
 */
async function measureTallyCaptionWrap(list: Locator, what: string): Promise<readonly TallyCaptionWrap[]> {
  interface Box { left: number; top: number; right: number; bottom: number }
  interface Cell {
    label: string;
    box: Box;
    figure: Box;
    caption: Box;
    words: { text: string; boxes: Box[] }[];
    lines: number;
  }
  const cells = await list.evaluate((element) => {
    const rect = (box: DOMRect | DOMRectReadOnly): Box => ({
      left: box.left, top: box.top, right: box.right, bottom: box.bottom,
    });
    const items = Array.from(element.children).filter((child) => child.tagName.toLowerCase() === "li");
    return items.map((cell): Cell => {
      const figure = cell.querySelector("strong");
      const caption = cell.querySelector("[data-tone]");
      if (figure === null || caption === null) throw new Error("the tally cell draws its number and caption");
      const walker = document.createTreeWalker(caption, NodeFilter.SHOW_TEXT);
      const words: { text: string; boxes: Box[] }[] = [];
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        for (const match of text.matchAll(/\S+/g)) {
          const at = match.index ?? 0;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + match[0].length);
          const boxes: Box[] = [];
          for (const one of Array.from(range.getClientRects())) {
            if (one.width > 0 && one.height > 0) boxes.push(rect(one));
          }
          words.push({ text: match[0], boxes });
        }
      }
      const tops = new Set<number>();
      for (const word of words) {
        for (const box of word.boxes) tops.add(Math.round(box.top));
      }
      return {
        label: (caption.textContent ?? "").trim(),
        box: rect(cell.getBoundingClientRect()),
        figure: rect(figure.getBoundingClientRect()),
        caption: rect(caption.getBoundingClientRect()),
        words,
        lines: tops.size,
      };
    });
  });
  assert.equal(cells.length, 4, `${what}: the narrowed tally draws its four cells`);
  return cells;
}

/**
 * Assert the project detail's composed layout at 1366 px in the light theme:
 * Details above Meetings in the left column, Work beside both in the right,
 * and Record management spanning the row below them. Every claim is measured
 * from the rendered rectangles and the computed grid longhands, so restoring
 * the base placement fails here without naming a rule.
 */
async function assertProjectPlacement(origin: string, path: string, what: string): Promise<void> {
  await browserFixture.withPage({ origin, path }, { width: 1366, theme: "light" }, async (view) => {
    const panels = ["Details", "Work", "Meetings", "Record management"] as const;
    const read: Record<string, {
      rowStart: string; rowEnd: string; colStart: string; colEnd: string;
      alignSelf: string; marginTop: string; box: { left: number; top: number; right: number; bottom: number };
    }> = {};
    for (const name of panels) {
      const panel = recordPanel(view, name);
      assert.equal(await panel.count(), 1, `${what}: the page draws one ${name} panel`);
      const css = await computedStyle(panel, [
        "grid-row-start", "grid-row-end", "grid-column-start", "grid-column-end", "align-self", "margin-top",
      ]);
      const box = await renderedBox(panel, `${what} ${name}`);
      read[name] = {
        rowStart: css["grid-row-start"] ?? "", rowEnd: css["grid-row-end"] ?? "",
        colStart: css["grid-column-start"] ?? "", colEnd: css["grid-column-end"] ?? "",
        alignSelf: css["align-self"] ?? "", marginTop: css["margin-top"] ?? "",
        box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
      };
    }
    const details = read["Details"]!;
    const work = read["Work"]!;
    const meetings = read["Meetings"]!;
    const management = read["Record management"]!;
    // Details leads the first row of the left column, at its natural height.
    assert.equal(details.rowStart, "1", `${what}: Details leads the grid`);
    assert.equal(details.colStart, "1", `${what}: Details takes the left column`);
    assert.equal(details.alignSelf, "start", `${what}: Details keeps its natural height`);
    // Meetings follows Details in the same column, independently of Work.
    assert.equal(meetings.rowStart, "2", `${what}: Meetings follows Details`);
    assert.equal(meetings.colStart, "1", `${what}: Meetings stays in the left column`);
    assert.notEqual(meetings.colStart, work.colStart, `${what}: Meetings does not follow Work`);
    assert.equal(meetings.marginTop, "0px", `${what}: the grid gap alone separates Details from Meetings`);
    assert.ok(meetings.box.top >= details.box.bottom, `${what}: Meetings sits below Details`);
    assert.ok(Math.abs(meetings.box.left - details.box.left) <= LAYOUT_EPSILON, `${what}: Meetings shares the left column`);
    // Work spans both rows of the right column, beside Details and Meetings.
    assert.equal(work.rowStart, "1", `${what}: Work starts beside Details`);
    assert.equal(work.colStart, "2", `${what}: Work takes the right column`);
    assert.equal(work.rowEnd, "3", `${what}: Work runs beside Details and Meetings`);
    assert.ok(Math.abs(work.box.top - details.box.top) <= LAYOUT_EPSILON, `${what}: Work starts level with Details`);
    assert.ok(work.box.left >= Math.max(details.box.right, meetings.box.right) - LAYOUT_EPSILON,
      `${what}: Work sits beside both left-column panels`);
    assert.ok(work.box.bottom >= meetings.box.bottom - LAYOUT_EPSILON, `${what}: Work runs at least to the foot of Meetings`);
    // Record management closes the page across the row below both columns.
    assert.equal(management.colStart, "1", `${what}: management starts at the first column`);
    assert.equal(management.colEnd, "-1", `${what}: management spans below both columns`);
    assert.ok(management.box.top >= Math.max(work.box.bottom, meetings.box.bottom) - LAYOUT_EPSILON,
      `${what}: management closes the page below both columns`);
    assert.ok(Math.abs(management.box.left - details.box.left) <= LAYOUT_EPSILON &&
      Math.abs(management.box.right - work.box.right) <= LAYOUT_EPSILON,
      `${what}: management spans the full grid width`);
  });
}

/** A rendered box's one vertical centre line. */
function centreOf(box: { readonly top: number; readonly bottom: number }): number {
  return (box.top + box.bottom) / 2;
}

/**
 * Assert the engagement page's Work and Meetings bands line up: one top, one
 * header height, one bottom edge, level heading and icon centres, and Work's
 * two actions on that same centre line. Every claim is measured from the
 * rendered rectangles in Chromium on the populated example at 1366 px in both
 * themes, so removing the shared head treatment fails here without naming a
 * rule.
 */
async function assertEngagementPanelAlignment(
  origin: string,
  path: string,
  what: string,
): Promise<void> {
  for (const theme of THEMES) {
    await browserFixture.withPage({ origin, path }, { width: 1366, theme }, async (view) => {
      const at = `${what} 1366/${theme}`;
      const work = recordPanel(view, "Work");
      const meetings = recordPanel(view, "Meetings");
      assert.equal(await work.count(), 1, `${at}: the page draws its Work panel once`);
      assert.equal(await meetings.count(), 1, `${at}: the page draws its Meetings panel once`);
      const workPanel = await renderedBox(work, `${at} Work panel`);
      const meetingsPanel = await renderedBox(meetings, `${at} Meetings panel`);
      assert.ok(
        Math.abs(workPanel.top - meetingsPanel.top) <= LAYOUT_EPSILON,
        `${at}: Work and Meetings start level (${workPanel.top} vs ${meetingsPanel.top})`,
      );
      const workHead = work.locator(":scope > [data-panel-head]").first();
      const meetingsHead = meetings.locator(":scope > [data-panel-head]").first();
      const workHeadBox = await renderedBox(workHead, `${at} Work head`);
      const meetingsHeadBox = await renderedBox(meetingsHead, `${at} Meetings head`);
      assert.ok(
        Math.abs(workHeadBox.height - meetingsHeadBox.height) <= LAYOUT_EPSILON,
        `${at}: both headers are one height (${workHeadBox.height} vs ${meetingsHeadBox.height})`,
      );
      assert.ok(
        Math.abs(workHeadBox.bottom - meetingsHeadBox.bottom) <= LAYOUT_EPSILON,
        `${at}: both headers end on one divider (${workHeadBox.bottom} vs ${meetingsHeadBox.bottom})`,
      );
      const workHeading = await renderedBox(workHead.locator("h2").first(), `${at} Work heading`);
      const meetingsHeading = await renderedBox(
        meetingsHead.locator("h2").first(),
        `${at} Meetings heading`,
      );
      assert.ok(
        Math.abs(centreOf(workHeading) - centreOf(meetingsHeading)) <= LAYOUT_EPSILON,
        `${at}: both headings sit on one centre line (${centreOf(workHeading)} vs ${centreOf(meetingsHeading)})`,
      );
      const workIcon = await renderedBox(workHead.locator(".head-icon").first(), `${at} Work icon`);
      const meetingsIcon = await renderedBox(
        meetingsHead.locator(".head-icon").first(),
        `${at} Meetings icon`,
      );
      assert.ok(
        Math.abs(centreOf(workIcon) - centreOf(meetingsIcon)) <= LAYOUT_EPSILON,
        `${at}: both icons sit on one centre line (${centreOf(workIcon)} vs ${centreOf(meetingsIcon)})`,
      );
      assert.ok(
        Math.abs(centreOf(workIcon) - centreOf(workHeading)) <= LAYOUT_EPSILON,
        `${at}: the Work icon is centred on its own heading (${centreOf(workIcon)} vs ${centreOf(workHeading)})`,
      );
      assert.ok(
        Math.abs(centreOf(meetingsIcon) - centreOf(meetingsHeading)) <= LAYOUT_EPSILON,
        `${at}: the Meetings icon is centred on its own heading (${centreOf(meetingsIcon)} vs ${centreOf(meetingsHeading)})`,
      );
      for (const label of ["Add task", "Add work item"] as const) {
        const action = workHead.getByRole("link", { name: label, exact: true }).first();
        assert.equal(await action.count(), 1, `${at}: Work offers its ${label} control once`);
        const actionBox = await renderedBox(action, `${at} Work ${label}`);
        assert.ok(
          Math.abs(centreOf(actionBox) - centreOf(workHeading)) <= LAYOUT_EPSILON,
          `${at}: ${label} is centred with the Work heading (${centreOf(actionBox)} vs ${centreOf(workHeading)})`,
        );
        assert.ok(
          Math.abs(centreOf(actionBox) - centreOf(workIcon)) <= LAYOUT_EPSILON,
          `${at}: ${label} is centred with the Work icon (${centreOf(actionBox)} vs ${centreOf(workIcon)})`,
        );
      }
    });
  }
}

/** True when `first` sits before `second` in the live document's order. */
async function precedes(first: Locator, second: Locator): Promise<boolean> {
  const [a, b] = await Promise.all([first.elementHandle(), second.elementHandle()]);
  assert.ok(a !== null && b !== null, "both elements are in the document");
  return await a!.evaluate(
    (element, other) =>
      (element.compareDocumentPosition(other as Node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    b!,
  );
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hierarchy-record-ui-"));
  roots.push(dir);
  return dir;
}

/** A clock pinned at midday on 2028-03-01, so no time zone shifts the day. */
function fixedClock(): () => Date {
  return () => new Date(2028, 2, 1, 12, 0, 0);
}

/** Install one fixed system clock for a test, restoring it afterwards. */
function withSystemClock(read: () => Date): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(read().getTime());
      else super(...(args as [number]));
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

/** Send one request over loopback HTTP with the canonical Host header. */
function send(
  base: string,
  path: string,
  form?: Record<string, string>,
  cookie?: string,
): Promise<Reply> {
  const url = new URL(base);
  const method = form === undefined ? "GET" : "POST";
  const body = form === undefined ? "" : new URLSearchParams(form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  if (cookie !== undefined) headers.cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The markup of `main`, without the shell's chrome. */
function mainBody(document: string): string {
  const start = document.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page renders the main landmark");
  const end = document.indexOf("</main>", start);
  return document.slice(start + '<main id="main">'.length, end < 0 ? undefined : end);
}

/**
 * The markup of one section, from its heading up to the close of the section
 * that encloses it. The walk increments the nesting on every nested opening
 * `<section>` tag and stops at the enclosing section's own closing tag, so a
 * section that holds its own nested groups returns their markup whole.
 */
function sectionOf(document: string, title: string): string {
  const body = mainBody(document);
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = body.indexOf(heading);
  assert.ok(start >= 0, `the page renders a ${title} section`);
  const before = body.slice(0, start);
  const depth = (before.match(/<section\b/g) ?? []).length - (before.match(/<\/section>/g) ?? []).length;
  const rest = body.slice(start);
  // Walk the nested elements: our own section close is the first close that
  // returns the nesting to one level above our start.
  let level = depth;
  const tokens = /<section\b|<\/section>/g;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(rest)) !== null) {
    if (match[0] === "<section") level += 1;
    else if (--level === depth - 1) return rest.slice(0, match.index);
  }
  return rest;
}

/**
 * The markup of one section inside an already-sliced fragment, from its heading
 * up to the close of the section that encloses it.
 */
function sectionIn(fragment: string, title: string): string {
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = fragment.indexOf(heading);
  assert.ok(start >= 0, `the fragment renders a ${title} section`);
  const before = fragment.slice(0, start);
  const depth = (before.match(/<section\b/g) ?? []).length - (before.match(/<\/section>/g) ?? []).length;
  const rest = fragment.slice(start);
  const tokens = /<section\b|<\/section>/g;
  let level = depth;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(rest)) !== null) {
    if (match[0] === "<section") level += 1;
    else if (--level === depth - 1) return rest.slice(0, match.index);
  }
  return rest;
}

/**
 * The markup of the one `.summary` element of `main`, from its own opening tag
 * to its closing tag, so a test checks that element itself rather than a slice
 * that happens to run to the next `</div>`.
 */
function summaryOf(fragment: string): string {
  const start = fragment.indexOf('data-record="summary"');
  assert.ok(start >= 0, "the page renders a marked record header");
  const open = fragment.lastIndexOf("<", start);
  const tag = /^<(header|div|section)\b/.exec(fragment.slice(open));
  assert.notEqual(tag, null, "the summary surface is a block element");
  const close = `</${tag![1]}>`;
  const end = fragment.indexOf(close, start);
  assert.ok(end > start, "the summary surface is closed");
  return fragment.slice(open, end + close.length);
}

/** The direct `h2` headings of `main`, in order: one per top-level section. */
function sectionHeadings(document: string): readonly string[] {
  return [
    ...mainBody(document).matchAll(/<section\b[^>]*class="section(?: [^"]*)?"[^>]*>\s*(?:<div class="panelhead"[^>]*>\s*(?:<span class="head-icon">[\s\S]*?<\/span>)?)?<h2>([\s\S]*?)<\/h2>/g),
  ].map((match) => unescapeHtml(match[1].replace(/<[^>]*>/g, "")));
}

/**
 * The composed client header of a client detail page: from its own opening
 * tag to its closing tag, so the header's own contents are checked directly
 * rather than by slicing the page.
 */
function clientHeaderOf(document: string): string {
  const start = document.search(/<header class="client-header[^"]*"[^>]*data-client-header>/u);
  assert.ok(start >= 0, "the page renders its composed client header");
  const end = document.indexOf("</header>", start);
  assert.ok(end > start, "the client header is closed");
  return document.slice(start, end + "</header>".length);
}

/** The markup of the one element carrying the fragment id, whole. */
function fragmentOf(document: string, id: string): string {
  const opening = new RegExp(`<(section|div)\\b[^>]*\\bid="${id}"[^>]*>`, "u").exec(document);
  assert.ok(opening !== null, `the page carries the #${id} fragment`);
  const start = opening.index;
  const tokens = /<(section|div)\b|<\/(section|div)>/g;
  tokens.lastIndex = start;
  let level = 0;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(document)) !== null) {
    if (match[0].startsWith("</")) {
      level -= 1;
      if (level === 0) return document.slice(start, match.index + match[0].length);
    } else {
      level += 1;
    }
  }
  assert.fail(`the #${id} fragment closes`);
}

/** The client page's Work pair: its Current tasks and its other work panels. */
function clientWorkFragment(document: string): string {
  return fragmentOf(document, "work");
}

/** The client page's Meetings pair: its history beside its Decisions panel. */
function clientMeetingFragment(document: string): string {
  return fragmentOf(document, "meetings");
}

/** The label each status tally row shows, in the order the rows appear. */
/** The count and label of each status tally row, in the order they appear. */
function tallyOf(fragment: string): readonly (readonly [number, string])[] {
  return [...fragment.matchAll(/<li>(\d+) ([^<]+)<\/li>/g)].map((match) => [
    Number(match[1]),
    unescapeHtml(match[2]),
  ] as const);
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

interface Anchor {
  readonly href: string;
  readonly label: string;
}

/** Every anchor of a fragment, in order. */
function anchorsOf(fragment: string): readonly Anchor[] {
  return [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => ({
    href: unescapeHtml(/\bhref="([^"]*)"/.exec(match[1])![1]),
    label: unescapeHtml(match[2].replace(/<[^>]*>/g, "")),
  }));
}

/** The one anchor labelled exactly `label`, with its destination. */
function anchorLabelled(fragment: string, label: string): Anchor {
  const found = anchorsOf(fragment).filter((anchor) => anchor.label === label);
  assert.equal(found.length, 1, `exactly one ${label} anchor`);
  return found[0];
}

/**
 * One `<li class="row">` entry of a compact list, from its opening tag to the
 * next top-level row's opening tag or the list's close. A row may nest its own
 * rows (an engagement row lists its projects), so the slice stops at the next
 * sibling rather than at the first inner `</li>`.
 */
function rowFor(fragment: string, href: string): string {
  const starts = [...fragment.matchAll(/<li class="row">/g)].map((m) => m.index!);
  const candidates = starts.map((start) => {
    // Walk the nested <li>/</li> pairs so an engagement row that lists its own
    // project rows is returned whole, and a project row inside it is not.
    const tokens = /<li\b|<\/li>/g;
    tokens.lastIndex = start;
    let level = 0;
    let match: RegExpExecArray | null;
    while ((match = tokens.exec(fragment)) !== null) {
      if (match[0] === "<li") level += 1;
      else if (--level === 0) return fragment.slice(start, match.index + "</li>".length);
    }
    return fragment.slice(start);
  });
  const found = candidates.filter((row) => row.includes(`href="${href}"`));
  assert.equal(found.length, 1, `exactly one row linking ${href}`);
  return found[0];
}

/** Start one server with the application's own routes. */
async function running(): Promise<{ readonly origin: string; readonly store: Store; close(): Promise<void> }> {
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

interface Seeded {
  readonly client: { readonly id: string; readonly name: string };
  readonly other: { readonly id: string };
  readonly e1: { readonly id: string; readonly name: string };
  readonly e2: { readonly id: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly onlyTask: { readonly id: string };
  readonly projectTask: { readonly id: string };
  readonly siblingTask: { readonly id: string };
}

/**
 * Client A with engagements E1 and E2, project P under E1, an engagement-only
 * task, a P task and a sibling client's task.
 */
async function seed(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Acme" });
  const other = await store.createClient({ name: "Sibling" });
  const e1 = await store.createEngagement({ clientId: client.id, name: "Discovery", status: "active" });
  const e2 = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const otherEngagement = await store.createEngagement({ clientId: other.id, name: "Elsewhere" });
  const project = await store.createProject({ engagementId: e1.id, name: "Prototype" });
  const onlyTask = await store.createTask({
    clientId: client.id,
    engagementId: e1.id,
    title: "Engagement-only task",
    status: "open",
  });
  const projectTask = await store.createTask({
    clientId: client.id,
    engagementId: e1.id,
    projectId: project.id,
    title: "P task",
    status: "open",
  });
  const siblingTask = await store.createTask({
    clientId: other.id,
    engagementId: otherEngagement.id,
    title: "Sibling task",
    status: "open",
  });
  return { client, other, e1, e2, project, onlyTask, projectTask, siblingTask };
}

describe("hierarchy: the example workspace's record names", () => {
  /**
   * The issue's example workspace: Northwind Advisory, its Q1 growth plan and
   * the Pricing review project holding one task, one decision and one dated
   * meeting. It runs in its own store so the shared seed's engagement-only work
   * and sibling coverage stay as they are. The Due reference day is local noon
   * on 5 December 2026.
   */
  async function example(store: Store) {
    const client = await store.createClient({ name: "Northwind Advisory" });
    assert.equal(client.id, "client-1", "the client takes the first id");
    const engagement = await store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
    assert.equal(engagement.id, "engagement-1", "the engagement takes the first id");
    const project = await store.createProject({ engagementId: engagement.id, name: "Pricing review" });
    assert.equal(project.id, "project-1", "the project takes the first id");
    const task = await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Draft the quarterly plan",
      status: "open",
      dueDate: "2026-12-02",
    });
    const item = await store.createItem({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      kind: "decision",
      title: "Decide on the regional split",
      state: "open",
    });
    const meeting = await store.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Weekly check-in",
      date: "2026-12-03",
    });
    return { client, engagement, project, task, item, meeting };
  }

  /** Every record the example draws: its stored row id, kind, destination and words. */
  const NAMES = [
    ["task-1", "task", "/tasks/task-1", "Draft the quarterly plan"],
    ["item-1", "item", "/items/item-1", "Decide on the regional split"],
    ["meeting-1", "meeting", "/meetings/meeting-1", "Weekly check-in"],
  ] as const;

  it("reads the engagement's record names apart from its creation controls at both widths and themes", async () => {
    const server = await running();
    try {
      const s = await example(server.store);
      // D1 and D2: the same isolated example, extended after creation, with the
      // project task assigned to Sam Rivera and due before the reference day, and
      // one projectless In progress task and one projectless open work item.
      const restore = withSystemClock(() => new Date(2026, 11, 5, 12, 0, 0));
      try {
        await server.store.updateTask(s.task.id, { owner: "Sam Rivera" });
        const projectlessTask = await server.store.createTask({
          clientId: s.client.id,
          engagementId: s.engagement.id,
          title: "Chase the vendor",
          status: "in_progress",
        });
        const projectlessItem = await server.store.createItem({
          clientId: s.client.id,
          engagementId: s.engagement.id,
          kind: "question",
          title: "Who signs off?",
          state: "open",
        });
        const page = await send(server.origin, `/engagements/${s.engagement.id}`);
        assert.equal(page.status, 200);
        const record = readRecord(page.body);
        const work = record.section("Work");
        const meetings = record.section("Meetings");

      // Each record name keeps its own destination and its own words.
      for (const [rowId, , href, name] of NAMES) {
        const title = record.rowTitleElement(rowId);
        assert.ok(title !== undefined, `${rowId} draws its own linked name`);
        assert.equal(visibleText(title), name);
        assert.equal(title.href, href);
      }

      // The adjacent creation controls keep their own distinct destinations.
      const addTask = record.panelActionElement(work.element, "Add task");
      const addWorkItem = record.panelActionElement(work.element, "Add work item");
      const addMeeting = record.panelActionElement(meetings.element, "Add meeting");
      assert.equal(addTask?.href, `/engagements/${s.engagement.id}/tasks/new`);
      assert.equal(addWorkItem?.href, `/engagements/${s.engagement.id}/items/new`);
      assert.equal(addMeeting?.href, `/engagements/${s.engagement.id}/meetings/new`);

      // The engagement's project group offers its own scoped controls: Open
      // project is navigation to the project, and the two creation controls
      // beside it keep their own scoped destinations.
      const group = record.projectGroup(work.element, s.project.id);
      const addGroupTask = record.groupActionElement(group.element, "Add task");
      const addGroupItem = record.groupActionElement(group.element, "Add work item");
      const openProject = record.groupActionElement(group.element, "Open project");
      const importLink = record.panelActionElement(meetings.element, "Import transcript");
      assert.equal(addGroupTask?.href, `/projects/${s.project.id}/tasks/new`);
      assert.equal(addGroupItem?.href, `/projects/${s.project.id}/items/new`);
      assert.equal(openProject?.href, `/projects/${s.project.id}`);
      assert.equal(
        importLink?.href,
        `/engagements/${s.engagement.id}/transcripts/import`,
        "Import transcript keeps its own engagement import destination",
      );
      // The two navigation links carry their own words and one leading glyph
      // each — the open folder for the project and the upload for the import —
      // while each adjacent Add action keeps one leading plus and nothing after
      // its label.
      assert.deepEqual(graphicsAround(openProject!), {
        label: "Open project",
        href: `/projects/${s.project.id}`,
        before: 1,
        after: 0,
      });
      assert.deepEqual(graphicsAround(importLink!), {
        label: "Import transcript",
        href: `/engagements/${s.engagement.id}/transcripts/import`,
        before: 1,
        after: 0,
      });
      assert.deepEqual(graphicsAround(addGroupTask!), {
        label: "Add task",
        href: `/projects/${s.project.id}/tasks/new`,
        before: 1,
        after: 0,
      });
      assert.deepEqual(graphicsAround(addGroupItem!), {
        label: "Add work item",
        href: `/projects/${s.project.id}/items/new`,
        before: 1,
        after: 0,
      });
      // Each project control keeps the project's own escaped name in its
      // accessible name, and its decorative glyph is marked with the name that
      // drew it.
      assert.equal(
        attrOf(openProject, "aria-label"),
        `Open project ${s.project.name}`,
        "Open project names its project for assistive technology",
      );
      assert.equal(attrOf(addGroupTask, "aria-label"), `Add task to ${s.project.name}`);
      assert.equal(attrOf(addGroupItem, "aria-label"), `Add work item to ${s.project.name}`);
      assert.equal(glyphIn(openProject), "open-folder", "Open project draws the open folder");
      assert.equal(glyphIn(importLink), "upload", "Import transcript draws the upload glyph");
      assert.deepEqual(graphicsAround(addTask!), {
        label: "Add task",
        href: `/engagements/${s.engagement.id}/tasks/new`,
        before: 1,
        after: 0,
      });
      assert.deepEqual(graphicsAround(addMeeting!), {
        label: "Add meeting",
        href: `/engagements/${s.engagement.id}/meetings/new`,
        before: 1,
        after: 0,
      });

      // D1: the engagement-wide Task counts count the projectless work and each
      // visible project's work once each, and the project group's own totals
      // count only its own; both read the same four statuses in the same order,
      // each with its own written label and tone.
      const engagementTally = record.tally(work.element);
      assert.deepEqual(
        engagementTally.pairs.map((pair) => [pair.count, pair.label]),
        [[1, "Open"], [1, "In progress"], [0, "Waiting"], [0, "Done"]],
        "Task counts count every task of the engagement exactly once",
      );
      assert.deepEqual(
        engagementTally.pairs.map((pair) => pair.status),
        ["open", "in_progress", "waiting", "done"],
        "Task counts read the four workflow statuses in order",
      );
      assert.deepEqual(
        engagementTally.pairs.map((pair) => pair.tone),
        ["neutral", "info", "warning", "success"],
        "each Task count keeps its own status tone",
      );
      assert.equal(engagementTally.openItems, "2 open work items");
      const groupTally = record.tally(group.element);
      assert.deepEqual(
        groupTally.pairs.map((pair) => [pair.count, pair.label]),
        [[1, "Open"], [0, "In progress"], [0, "Waiting"], [0, "Done"]],
        "Project totals count only this project's work",
      );
      assert.deepEqual(
        groupTally.pairs.map((pair) => pair.status),
        ["open", "in_progress", "waiting", "done"],
        "Project totals read the same four statuses in the same order",
      );
      assert.equal(groupTally.openItems, "1 open work item", "the project singular names its one item");

      // D1 layout: both tallies are rendered lists with the same four columns,
      // so corresponding statuses line up across the two scopes, and each
      // caption sits on its own line beneath its number where it stays
      // individually readable at both widths and themes. Everything below is
      // measured in Chromium at the width and theme under test, so restoring
      // the original engagement tally rules (a wrapping one-line list, and the
      // shared nowrap caption) fails here at the phone width.
      const engagementList = record.page.within(work.element, "data-count-scope")[0];
      const groupList = record.page.within(group.element, "data-count-scope")[0];
      assert.ok(engagementList !== undefined && groupList !== undefined, "both scopes serve their own tally list");
      assert.equal(attrOf(engagementList, "data-count-scope"), "engagement", "the first Work tally is the engagement's own");
      assert.equal(attrOf(groupList, "data-count-scope"), "project", "the project group serves its own totals");
      await atEachViewport(server.origin, `/engagements/${s.engagement.id}`, async (view, width, theme, at) => {
        const engagementTallyList = view
          .locator('[data-tally-block="engagement"] ul[data-count-scope]')
          .first();
        const groupTallyList = view
          .locator(`[data-project-scope="${s.project.id}"] ul[data-count-scope]`)
          .first();
        assert.equal(await engagementTallyList.count(), 1, `${at}: the engagement's own tally is drawn once`);
        assert.equal(await groupTallyList.count(), 1, `${at}: the project group draws its own totals once`);
        assert.equal(await engagementTallyList.getAttribute("data-count-scope"), "engagement",
          `${at}: the first Work tally is the engagement's own`);
        assert.equal(await groupTallyList.getAttribute("data-count-scope"), "project",
          `${at}: the project group serves its own totals`);
        // D1 layout: both tallies are read from the rendered page, so the
        // columns, the captions and the card's own width are measured as the
        // reader meets them. Every figure sits above its complete single-line
        // caption, the four columns of the two scopes stand over each other and
        // neither list overflows the Work card at either width or theme.
        const engagementCells = await measureTallyList(engagementTallyList, `${at} Task counts`);
        const groupCells = await measureTallyList(groupTallyList, `${at} Project totals`);
        const workPanel = recordPanel(view, "Work");
        assert.equal(await workPanel.count(), 1, `${at}: the page draws its Work panel once`);
        const workBox = await renderedBox(workPanel, `${at} Work panel`);
        const workOverflow = await workPanel.evaluate((element) => ({
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        }));
        assert.ok(
          workOverflow.scrollWidth <= workOverflow.clientWidth,
          `${at}: Work keeps its content inside the card (${workOverflow.scrollWidth} vs ${workOverflow.clientWidth})`,
        );
        for (const [name, cells] of [
          ["Task counts", engagementCells],
          ["Project totals", groupCells],
        ] as const) {
          assert.deepEqual(
            cells.map((cell) => cell.value),
            ["open", "in_progress", "waiting", "done"],
            `${at}: ${name} keeps its four statuses in workflow order`,
          );
          assert.deepEqual(
            cells.map((cell) => cell.label),
            ["Open", "In progress", "Waiting", "Done"],
            `${at}: ${name} words every status on its own`,
          );
          assert.deepEqual(
            cells.map((cell) => cell.tone),
            ["neutral", "info", "warning", "success"],
            `${at}: ${name} keeps each status's own tone`,
          );
          // Equal columns, positive separation and left alignment are read from
          // the rendered columns themselves: the four cells of each scope share
          // one width and stand apart, and no figure leaves its column's left
          // edge.
          const widest = Math.max(...cells.map((one) => one.box.right - one.box.left));
          for (const [index, cell] of cells.entries()) {
            const label = cell.label;
            const width = cell.box.right - cell.box.left;
            assert.ok(width > 0, `${at}: ${name} lays ${label} a positive column (${width})`);
            assert.ok(
              Math.abs(width - widest) <= LAYOUT_EPSILON,
              `${at}: ${name} gives ${label} one of four equal columns (${width} vs ${widest})`,
            );
            assert.ok(
              cell.figure.left - cell.box.left <= LAYOUT_EPSILON,
              `${at}: ${name} left-aligns ${label}'s number in its column (${cell.figure.left - cell.box.left})`,
            );
            assert.ok(
              cell.caption.left - cell.box.left <= LAYOUT_EPSILON,
              `${at}: ${name} left-aligns ${label}'s caption in its column (${cell.caption.left - cell.box.left})`,
            );
            assert.equal(
              cell.fragments.length,
              1,
              `${at}: ${name} keeps ${label} on one line (${cell.fragments.length} fragments)`,
            );
            assert.ok(
              cell.caption.top >= cell.figure.bottom - LAYOUT_EPSILON,
              `${at}: ${name} sets ${label} beneath its figure (${cell.caption.top} vs ${cell.figure.bottom})`,
            );
            for (const [part, box] of [["figure", cell.figure], ["caption", cell.caption]] as const) {
              assert.ok(
                box.left >= cell.box.left - LAYOUT_EPSILON && box.right <= cell.box.right + LAYOUT_EPSILON,
                `${at}: ${name} keeps ${label}'s ${part} inside its own column`,
              );
            }
            for (const fragment of cell.fragments) {
              assert.ok(
                fragment.left >= cell.box.left - LAYOUT_EPSILON &&
                  fragment.right <= cell.box.right + LAYOUT_EPSILON,
                `${at}: ${name} keeps the whole ${label} word inside its own column`,
              );
            }
            assert.ok(
              cell.box.left >= workBox.left - LAYOUT_EPSILON && cell.box.right <= workBox.right + LAYOUT_EPSILON,
              `${at}: ${name} keeps ${label}'s column inside Work`,
            );
            if (index > 0) {
              const before = cells[index - 1]!.box;
              const gap = cell.box.left - before.right;
              assert.ok(
                gap >= 1 - LAYOUT_EPSILON,
                `${at}: ${name} separates ${label} from the column before it (${gap})`,
              );
            }
          }
        }
        // The captions keep their natural wrapping: with the list narrowed until
        // a two-word caption no longer fits on one line, `In progress` takes two
        // lines whole rather than overflowing its column, the four columns stay
        // equal and the list stays inside Work. Nothing here names a wrap rule.
        await squeezeTally(engagementTallyList, `${at} Task counts`);
        await squeezeTally(groupTallyList, `${at} Project totals`);
        for (const [name, list] of [
          ["Task counts", engagementTallyList],
          ["Project totals", groupTallyList],
        ] as const) {
          const wrapped = await measureTallyCaptionWrap(list, `${at} ${name}`);
          const inProgress = wrapped.find((cell) => cell.label === "In progress");
          assert.ok(inProgress !== undefined, `${at}: ${name} still words its In progress caption`);
          assert.ok(
            inProgress.lines >= 2,
            `${at}: ${name} wraps In progress onto more than one line when its column narrows (${inProgress.lines} lines)`,
          );
          assert.deepEqual(
            inProgress.words.map((word) => word.text),
            ["In", "progress"],
            `${at}: ${name} keeps both written words of its In progress caption`,
          );
          for (const word of inProgress.words) {
            assert.ok(word.boxes.length > 0, `${at}: ${name} draws the word ${word.text}`);
            for (const box of word.boxes) {
              assert.ok(
                box.left >= inProgress.box.left - LAYOUT_EPSILON &&
                  box.right <= inProgress.box.right + LAYOUT_EPSILON,
                `${at}: ${name} keeps ${word.text} inside its own column while it wraps`,
              );
            }
          }
          assert.ok(
            inProgress.caption.top >= inProgress.figure.bottom - LAYOUT_EPSILON,
            `${at}: ${name} keeps the wrapped caption beneath its figure`,
          );
          const widths = wrapped.map((cell) => cell.box.right - cell.box.left);
          assert.ok(
            Math.max(...widths) - Math.min(...widths) <= LAYOUT_EPSILON,
            `${at}: ${name} keeps its four columns equal while a caption wraps (${widths.join(", ")})`,
          );
          for (const [index, cell] of wrapped.entries()) {
            assert.ok(
              cell.box.left >= workBox.left - LAYOUT_EPSILON && cell.box.right <= workBox.right + LAYOUT_EPSILON,
              `${at}: ${name} keeps ${cell.label}'s wrapped column inside Work`,
            );
            if (index > 0) {
              assert.ok(
                cell.box.left - wrapped[index - 1]!.box.right >= 1 - LAYOUT_EPSILON,
                `${at}: ${name} keeps ${cell.label} clear of the column before it while it wraps`,
              );
            }
          }
        }
        // Corresponding figures and captions stand in the same places across the
        // two scopes, so a reader compares the engagement's Task counts with the
        // project's Project totals column by column.
        for (const [index, cell] of engagementCells.entries()) {
          const other = groupCells[index]!;
          for (const [what, one, two] of [
            ["column", cell.box, other.box],
            ["figure", cell.figure, other.figure],
            ["caption", cell.caption, other.caption],
          ] as const) {
            assert.ok(
              Math.abs(one.left - two.left) <= LAYOUT_EPSILON &&
                Math.abs(one.right - two.right) <= LAYOUT_EPSILON,
              `${at}: the ${cell.label} ${what} lines up across both scopes (${JSON.stringify(one)} vs ${JSON.stringify(two)})`,
            );
          }
        }
        assert.ok(
          engagementCells[0]!.box.left >= workBox.left &&
            engagementCells[3]!.box.right <= workBox.right + LAYOUT_EPSILON,
          `${at}: Task counts spans the Work card's content width`,
        );
        // Neither list adds an inline inset of its own beyond the one common
        // Work inset, so the two tallies of the same card accumulate the same
        // content edge from both card edges and stand over each other.
        const engagementEdges = await accumulatedInlineEdges(engagementTallyList, workPanel, `${at} Task counts`);
        const groupEdges = await accumulatedInlineEdges(groupTallyList, workPanel, `${at} Project totals`);
        assert.ok(engagementEdges.start > 0 && engagementEdges.end > 0, `${at}: Task counts keeps a gutter from both edges`);
        assert.ok(Math.abs(engagementEdges.end - engagementEdges.start) <= LAYOUT_EPSILON,
          `${at}: Task counts is symmetric (${engagementEdges.start} vs ${engagementEdges.end})`);
        assertEdgesEqual(groupEdges, engagementEdges, `${at}: both tallies accumulate the same inline edges`);
      });

      // D2: the project's task and decision stay inside Work with their own
      // linked titles, owner, date, urgency, decision state and named pencils.
      const taskRow = record.row(s.task.id);
      assert.equal(taskRow.title, "Draft the quarterly plan");
      assert.equal(taskRow.detailHref, `/tasks/${s.task.id}`);
      assert.equal(taskRow.editHref, `/tasks/${s.task.id}/edit`);
      assert.equal(taskRow.datetime, "2026-12-02", "the row states the stored due date");
      assert.match(taskRow.text, /Sam Rivera/, "the row names its owner");
      assert.match(taskRow.text, /Overdue/, "the row states its urgency against the reference day");
      const taskTitle = record.rowTitleElement(s.task.id)!;
      const taskEdit = record.rowEditElement(s.task.id)!;
      assert.ok(taskTitle !== undefined && taskEdit !== undefined, "the task row draws its own title and pencil");
      assert.deepEqual(graphicsAround(taskEdit), {
        label: "Edit Draft the quarterly plan",
        href: `/tasks/${s.task.id}/edit`,
        before: 1,
        after: 0,
      });
      const itemRow = record.row(s.item.id);
      assert.equal(itemRow.title, "Decide on the regional split");
      assert.equal(itemRow.editHref, `/items/${s.item.id}/edit`);
      assert.match(itemRow.text, /Decision/, "the decision row states its kind");
      assert.match(itemRow.text, /Open/, "the decision row states its open state");

      await atEachViewport(server.origin, `/engagements/${s.engagement.id}`, async (view, width, theme, at) => {
        const workHead = recordPanel(view, "Work").locator(":scope > [data-panel-head]");
        const meetingsHead = recordPanel(view, "Meetings").locator(":scope > [data-panel-head]");
        const addTaskLink = workHead.getByRole("link", { name: "Add task", exact: true }).first();
        const addMeetingLink = meetingsHead.getByRole("link", { name: "Add meeting", exact: true }).first();
        const importTranscript = meetingsHead.getByRole("link", { name: "Import transcript", exact: true }).first();
        const groupHead = view.locator(`[data-project-scope="${s.project.id}"] [data-group-head]`).first();
        const openProjectLink = groupHead.getByRole("link", { name: `Open project ${s.project.name}`, exact: true }).first();
        const titles: Record<string, Locator> = {
          "task-1": rowTitle(view, "task-1"),
          "item-1": rowTitle(view, "item-1"),
          "meeting-1": rowTitle(view, "meeting-1"),
        };
        for (const [rowId, kind, href, name] of NAMES) {
          const title = titles[rowId]!;
          assert.equal(await title.count(), 1, `${at}: ${rowId} draws its own linked name`);
          assert.equal((await title.innerText()).trim(), name, `${at}: ${rowId} names ${name}`);
          assert.equal(await title.getAttribute("href"), href, `${at}: ${rowId} opens its own record`);
          const own = await observePair(view, title, kind === "meeting" ? addMeetingLink : addTaskLink, `${at} ${name}`);
          assert.ok(own.titleReads, `${at}: ${name} takes the body ink at title weight`);
          assert.ok(own.toldApart, `${at}: ${name} is told apart from its creation control`);
          assert.ok(recognisableAction(own.action), `${at}: the creation control still reads as an action`);
        }
        // The visited reading is taken on a disposable page with the link
        // states exchanged, so this page's own links stay as the reader sees them.
        const visited = await visitedOf(server.origin, `/engagements/${s.engagement.id}`, width, theme, [
          ["task title", (page) => rowTitle(page, "task-1")],
          ["item title", (page) => rowTitle(page, "item-1")],
          ["meeting title", (page) => rowTitle(page, "meeting-1")],
        ]);
        const tokens = await titleTokens(view);
        for (const [rowId, , , name] of NAMES) {
          const key = rowId === "task-1" ? "task title" : rowId === "item-1" ? "item title" : "meeting title";
          assert.ok(presentationReadsAsTitle(visited[key]!, tokens), `${at}: the visited ${name} keeps the body ink`);
        }
        // On the engagement page the project name in Projects reads as the
        // record it is, while Open project in Work reads as a link beside it,
        // even though both open the same destination.
        const projectName = view.locator(`[data-project-row][data-record-id="${s.project.id}"] a`).first();
        assert.equal(await projectName.count(), 1, `${at}: the project name is one linked row name`);
        assert.equal(await projectName.getAttribute("href"), `/projects/${s.project.id}`);
        const projectReading = await observePair(view, projectName, openProjectLink, `${at} project name`);
        assert.ok(projectReading.titleReads, `${at}: Pricing review reads as a record name`);
        assert.ok(projectReading.toldApart, `${at}: Pricing review is told apart from Open project`);
        assert.ok(
          recognisableAction(projectReading.titleTreatment) === false,
          `${at}: the record name draws no control surface`,
        );
        // Open project is told apart from the plain project name it repeats by
        // its own tinted action surface and its open-folder glyph.
        assert.notEqual(projectReading.title.colour, projectReading.other.colour, `${at}: Open project paints its own ink`);
        const importBesideAdd = await observePair(view, addMeetingLink, importTranscript, `${at} create and import links`);
        assert.ok(importBesideAdd.action.accent, `${at}: Import transcript keeps the accent word`);
      });
      assert.equal((await send(server.origin, "/projects/project-1")).status, 200, "the project name opens the project");
      assert.equal((await send(server.origin, "/projects/project-1/tasks/new")).status, 200, "the project Add task opens its chooser");
      assert.equal((await send(server.origin, "/tasks/task-1")).status, 200, "the task name opens the task");
      } finally {
        restore();
      }
    } finally {
      await server.close();
    }
  });

  it("reads the project page's record names apart from their creation controls at both widths and themes", async () => {
    const server = await running();
    try {
      const s = await example(server.store);
      const page = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      const work = record.section("Work");
      const meetings = record.section("Meetings");
      for (const [rowId, , href, name] of NAMES) {
        const title = record.rowTitleElement(rowId);
        assert.ok(title !== undefined, `${rowId} draws its own linked name`);
        assert.equal(visibleText(title), name);
        assert.equal(title.href, href);
      }
      // The project's Work and Meetings headers each group their own scoped
      // creation controls, in the order the panel offers them.
      assert.deepEqual(
        record.headerActions(work.element).map((action) => [action.label, action.href]),
        [
          ["Add task", `/projects/${s.project.id}/tasks/new`],
          ["Add work item", `/projects/${s.project.id}/items/new`],
        ],
        "the project offers its own Add task then Add work item in Work's header",
      );
      assert.deepEqual(
        record.headerActions(meetings.element).map((action) => [action.label, action.href]),
        [
          ["Add meeting", `/projects/${s.project.id}/meetings/new`],
          ["Import transcript", `/projects/${s.project.id}/transcripts/import`],
        ],
        "the project offers its own Add meeting then Import transcript in Meetings' header",
      );
      assert.equal(record.linksTo(`/projects/${s.project.id}/tasks/new`).length, 1, "Add task appears once");
      assert.equal(record.linksTo(`/projects/${s.project.id}/items/new`).length, 1, "Add work item appears once");
      assert.equal(record.linksTo(`/projects/${s.project.id}/meetings/new`).length, 1, "Add meeting appears once");
      assert.equal(
        record.linksTo(`/projects/${s.project.id}/transcripts/import`).length,
        1,
        "Import transcript appears once",
      );
      const addTask = record.panelActionElement(work.element, "Add task");
      assert.ok(addTask !== undefined, "the project offers Add task for its own scope");
      const addMeet = record.panelActionElement(meetings.element, "Add meeting");
      assert.equal(addMeet?.href, `/projects/${s.project.id}/meetings/new`);
      const addTaskAnchor = record.page
        .links(work.element)
        .find((anchor) => visibleText(anchor) === "Add task" && anchor.href === `/projects/${s.project.id}/tasks/new`);
      const addMeetAnchor = record.page
        .links(meetings.element)
        .find((anchor) => visibleText(anchor) === "Add meeting");
      assert.ok(addTaskAnchor !== undefined && addMeetAnchor !== undefined, "both creation controls are anchors");
      await atEachViewport(server.origin, `/projects/${s.project.id}`, async (view, width, theme, at) => {
        const addTaskLink = recordPanel(view, "Work")
          .locator(":scope > [data-panel-head]")
          .getByRole("link", { name: "Add task", exact: true })
          .first();
        const addMeetingLink = recordPanel(view, "Meetings")
          .locator(":scope > [data-panel-head]")
          .getByRole("link", { name: "Add meeting", exact: true })
          .first();
        for (const [rowId, kind, href, name] of NAMES) {
          const title = rowTitle(view, rowId);
          assert.equal(await title.count(), 1, `${at}: ${rowId} draws its own linked name`);
          assert.equal((await title.innerText()).trim(), name, `${at}: ${rowId} names ${name}`);
          assert.equal(await title.getAttribute("href"), href, `${at}: ${rowId} opens its own record`);
          const own = await observePair(view, title, kind === "meeting" ? addMeetingLink : addTaskLink, `${at} ${name}`);
          assert.ok(own.titleReads, `${at}: ${name} takes the body ink at title weight`);
          assert.ok(own.toldApart, `${at}: ${name} is told apart from its creation control`);
          assert.ok(recognisableAction(own.action), `${at}: the creation control still reads as an action`);
        }
        const visited = await visitedOf(server.origin, `/projects/${s.project.id}`, width, theme, [
          ["task title", (page) => rowTitle(page, "task-1")],
          ["item title", (page) => rowTitle(page, "item-1")],
          ["meeting title", (page) => rowTitle(page, "meeting-1")],
        ]);
        const tokens = await titleTokens(view);
        for (const [rowId, , , name] of NAMES) {
          const key = rowId === "task-1" ? "task title" : rowId === "item-1" ? "item title" : "meeting title";
          assert.ok(presentationReadsAsTitle(visited[key]!, tokens), `${at}: the visited ${name} keeps the body ink`);
        }
      });
      assert.equal((await send(server.origin, `/projects/${s.project.id}/tasks/new`)).status, 200);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: the Clients collection", () => {
  it("leads with one Add client and links exactly the visible clients", async () => {
    const server = await running();
    try {
      // Zero clients: one Clients heading, one Add client, the exact sentence.
      const empty = await send(server.origin, "/clients");
      assert.equal(empty.status, 200);
      const headings = [...empty.body.matchAll(/<h1>([\s\S]*?)<\/h1>/g)];
      assert.equal(headings.length, 1, "one h1");
      assert.equal(unescapeHtml(headings[0][1]), "Clients");
      const emptyMain = mainBody(empty.body);
      assert.equal(anchorsOf(emptyMain).filter((a) => a.label === "Add client").length, 1);
      assert.equal(anchorLabelled(emptyMain, "Add client").href, "/clients/new");
      assert.ok(emptyMain.indexOf("Add client") < emptyMain.indexOf("No clients in this workspace yet."));
      assert.match(emptyMain, /No clients in this workspace yet\./);

      const seeded = await seed(server.store);
      const listed = await send(server.origin, "/clients");
      const main = mainBody(listed.body);
      assert.equal(anchorsOf(main).filter((a) => a.label === "Add client").length, 1);
      // Exactly the visible clients, in stored order.
      const clientLinks = anchorsOf(main).filter((a) => a.href.startsWith("/clients/") && a.href !== "/clients/new");
      assert.deepEqual(clientLinks.map((a) => a.href), [
        `/clients/${seeded.client.id}`,
        `/clients/${seeded.other.id}`,
      ]);

      // An archived client leaves the collection but keeps its own page.
      await server.store.setArchived("client", seeded.other.id, true);
      const after = await send(server.origin, "/clients");
      const remaining = anchorsOf(mainBody(after.body)).filter(
        (a) => a.href.startsWith("/clients/") && a.href !== "/clients/new",
      );
      assert.deepEqual(remaining.map((a) => a.href), [`/clients/${seeded.client.id}`]);
      assert.equal((await send(server.origin, `/clients/${seeded.other.id}`)).status, 200);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: summaries and direct sections", () => {
  it("opens each detail page on its summary and then its own sections in order", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const client = await send(server.origin, `/clients/${s.client.id}`);
      const clientMain = mainBody(client.body);
      // The shell's one h1 sits inside the composed client header, and the
      // header carries the status, the visible-engagement count and Edit.
      const header = clientHeaderOf(clientMain);
      const headings = [...clientMain.matchAll(/<h1>([\s\S]*?)<\/h1>/g)];
      assert.equal(headings.length, 1, "the client page carries exactly one h1");
      assert.equal(unescapeHtml(headings[0][1]), s.client.name);
      assert.ok(header.includes(headings[0][0]), "the one h1 is inside the client header");
      assert.ok(header.includes(statusBadge("active")), "the header carries the Active badge");
      assert.match(header, new RegExp(`${escapeHtml("2 visible engagements")}`));
      assert.equal(anchorLabelled(header, "Edit client").href, `/clients/${s.client.id}/edit`);
      assert.ok(header.includes("Client profile"), "the header names the record type");
      // The jump bar follows the header, and each in-page destination lands on
      // a real fragment of the page below it.
      const jump = /<nav class="client-jump" aria-label="Client sections">([\s\S]*?)<\/nav>/.exec(clientMain)?.[1] ?? "";
      assert.ok(jump !== "", "the page renders its labelled jump bar");
      assert.ok(clientMain.indexOf("</header>") < clientMain.indexOf('class="client-jump"'), "the jump bar follows the header");
      for (const [label, fragment] of [
        ["Profile", "profile"],
        ["Work", "work"],
        ["Meetings", "meetings"],
      ] as const) {
        assert.equal(anchorLabelled(jump, label).href, `#${fragment}`);
        assert.ok(fragmentOf(clientMain, fragment).length > 0, `#${fragment} resolves`);
      }
      // The board entry is one anchor carrying the board glyph, the readable
      // label and the forward arrow: one focus stop, one destination.
      const board = new ClientPage(client.body).boardLink;
      assert.ok(board !== undefined, "the jump bar carries one Client board link");
      assert.equal(board.label, "Client board");
      assert.equal(board.href, `/clients/${s.client.id}/kanban`);
      assert.equal(board.before, 1, "a decorative graphic precedes the label");
      assert.equal(board.after, 1, "a decorative graphic follows the label");
      assert.equal(anchorLabelled(jump, "Client board").href, `/clients/${s.client.id}/kanban`);
      // The approved client mockup's cards down the page: Profile, Engagements,
      // Current tasks, the remaining-groups Work items card, Meetings, the
      // Decisions card that closes the Meetings stack, then Record management.
      assert.deepEqual(sectionHeadings(client.body), [
        "Profile",
        "Engagements",
        "Current tasks",
        "Work items",
        "Meetings",
        "Decisions",
        "Record management",
      ]);

      // The engagement opens on its own summary, read through the record
      // reader: one served heading, the status badge with its tone, the
      // visible-project count and the one labelled Edit, then its panels in
      // their documented order.
      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const engagementRecord = readRecord(engagement.body);
      assert.equal(engagementRecord.title(), s.e1.name, "the one heading names the engagement");
      assert.ok(engagementRecord.inSummary(engagementRecord.heading()), "the heading sits inside the summary");
      assert.equal(engagementRecord.hasFact("Name"), false, "the summary repeats no Name fact");
      const engagementStatus = engagementRecord.fact("Status");
      assert.equal(engagementStatus.text, "Active", "the status reads as its written word");
      assert.ok(engagementStatus.value.includes(statusBadge("active")), "the status keeps its shared badge and tone");
      assert.equal(engagementRecord.fact("Projects").text, "1 visible project");
      assert.deepEqual(engagementRecord.edit(), {
        label: "Edit engagement",
        href: `/engagements/${s.e1.id}/edit`,
      });
      // The engagement header offers its ordered actions, Start timer then
      // Edit engagement, and the full edit destination stays reachable (the
      // edit disclosure trigger names it on the page beside the popover form).
      assert.deepEqual(
        engagementRecord.summaryActions().map((action) => action.label),
        ["Start timer", "Edit engagement"],
        "the engagement header keeps its ordered actions",
      );
      assert.equal(
        engagementRecord.summaryActions().find((action) => action.label === "Edit engagement")?.href,
        `/engagements/${s.e1.id}/edit`,
        "the header edit leads to the engagement's full edit form",
      );
      assert.deepEqual(engagementRecord.sectionTitles(), ["Details", "Projects", "Work", "Meetings", "Record management"]);
      // The Edit engagement disclosure opens its own dialog: the saved field
      // pair and explanation live inside the popover, distinct from Details,
      // and the dialog's full-edit link is told apart from the Profile fallback.
      {
        const page = new Page(engagement.body);
        const trigger = page.withAttr("data-edit-href").find((node) => attrOf(node, "data-edit-href") === `/engagements/${s.e1.id}/edit`);
        assert.ok(trigger !== undefined, "the engagement header opens its edit disclosure");
        const dialog = page.byId(attrOf(trigger, "popovertarget"));
        assert.ok(dialog !== undefined, "the disclosure target is the Edit engagement dialog");
        const rateInputs = page.descendants(dialog).filter((node) => node.tag === "input" && attrOf(node, "name") === "hourlyRate");
        assert.equal(rateInputs.length, 1, "the dialog carries one rate control");
        assert.ok(attrOf(rateInputs[0], "aria-describedby").includes("edit-field-hourlyRate-help"), "the rate names its own explanation");
        const editNote = page.within(dialog, "data-engagement-rate-help");
        assert.equal(editNote.length, 1, "the dialog explains the price in effect");
        assert.ok(visibleText(editNote[0]).includes("Enter 0 for $0.00."), "the dialog states the zero guidance");
        assert.ok(
          visibleText(page.descendants(dialog).find((node) => node.tag === "p" && visibleText(node).includes("Changes to the rate"))).includes(
            "Changes to the rate apply only to new entries.",
          ),
          "the dialog keeps the new-entries-only note",
        );
        // The dialog's own full-edit link and the Profile fallback are different destinations.
        const links = page.links(dialog).map((anchor) => ({ label: visibleText(anchor), href: anchor.href ?? "" }));
        assert.ok(links.some((l) => l.label === "Open the full edit form" && l.href === `/engagements/${s.e1.id}/edit`), "the dialog opens the full edit form");
        assert.ok(links.filter((l) => l.href.endsWith("#profile")).length === 1, "the fallback links the owning Profile once");
      }

      // The project page reads the same way, with its own status and Edit.
      const project = await send(server.origin, `/projects/${s.project.id}`);
      const projectRecord = readRecord(project.body);
      assert.equal(projectRecord.title(), s.project.name, "the one heading names the project");
      assert.equal(projectRecord.hasFact("Name"), false, "the summary repeats no Name fact");
      const projectStatus = projectRecord.fact("Status");
      assert.equal(projectStatus.text, "Planned");
      assert.ok(projectStatus.value.includes(statusBadge("planned")));
      assert.deepEqual(projectRecord.edit(), {
        label: "Edit project",
        href: `/projects/${s.project.id}/edit`,
      });
      assert.equal(
        projectRecord.linksTo(`/projects/${s.project.id}/edit`).filter((a) => a.label === "Edit project").length,
        1,
        "one labelled Edit project destination in main",
      );
      assert.deepEqual(projectRecord.sectionTitles(), ["Details", "Work", "Meetings", "Record management"]);

      // The engagement and project pages keep the shared record summary: it
      // immediately follows the shell heading, and the shell heading is the
      // only h1 above it. The client page's summary is its composed header
      // instead, which carries the same one h1 and its one Edit.
      for (const [page, edit] of [
        [engagement, "Edit engagement"],
        [project, "Edit project"],
      ] as const) {
        // The one h1 sits inside the record header, which opens main, and the
        // header carries the labelled facts and the one family-specific Edit.
        assert.match(mainBody(page.body).trimStart(), /^<header class="record-header"[\s\S]*<h1>[\s\S]*?<\/h1>[\s\S]*data-record="facts"/);
        assert.ok(mainBody(page.body).indexOf('data-record="summary"') < mainBody(page.body).indexOf("<section"));
        assert.equal((page.body.match(/<h1>/g) ?? []).length, 1);
        // The header carries the labelled edit action exactly once, and it
        // names the record's full edit destination.
        const headerEdits = readRecord(page.body)
          .summaryActions()
          .filter((action) => action.label === edit && action.href.endsWith("/edit"));
        assert.equal(headerEdits.length, 1, `${edit} appears once in the header actions`);
      }
      assert.equal((client.body.match(/<h1>/g) ?? []).length, 1);
      assert.equal(anchorsOf(clientMain).filter((a) => a.label === "Edit client").length, 1);

      // No section uses its own action's literal label as a heading.
      for (const page of [client, engagement, project]) {
        for (const heading of sectionHeadings(page.body)) {
          assert.ok(!["Add client", "Add engagement", "Add project", "Add task", "Add work item", "Add meeting"].includes(heading), heading);
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: client-scoped work and creation paths", () => {
  it("lists exactly the client's current tasks and follows its Add task to the client chooser", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/clients/${s.client.id}`);
      // The Work jump lands on the pair whose Current tasks panel carries the
      // client's own tasks, each exactly once and never the sibling client's.
      const work = fragmentOf(mainBody(page.body), "work");
      for (const task of [s.onlyTask, s.projectTask]) {
        assert.equal(work.split(`href="/tasks/${task.id}"`).length - 1, 1, task.id);
      }
      assert.ok(!work.includes(`href="/tasks/${s.siblingTask.id}"`));
      assert.ok(!page.body.includes("Sibling task"));
      // The client's one Add task chooser leads its Current tasks panel, before
      // that panel's rows; its one Add work item chooser leads the Work items
      // card's header beside that card's counted Show closed switch.
      const current = sectionIn(work, "Current tasks");
      assert.equal(anchorLabelled(current, "Add task").href, `/new/task?client=${s.client.id}`);
      const meetingsStack = fragmentOf(mainBody(page.body), "meetings");
      const workItemsHeader = sectionIn(work, "Work items");
      assert.equal(anchorLabelled(workItemsHeader, "Add work item").href, `/new/work-item?client=${s.client.id}`);
      assert.ok(current.indexOf("Add task") < current.indexOf('<li class="row">'));

      // Following it offers exactly this client's engagements.
      const chooser = await send(server.origin, anchorLabelled(work, "Add task").href);
      assert.equal(chooser.status, 200);
      const choices = anchorsOf(mainBody(chooser.body)).filter((a) => a.label.includes("—"));
      assert.deepEqual(
        choices.map((a) => a.href).sort(),
        [`/engagements/${s.e1.id}/tasks/new`, `/engagements/${s.e2.id}/tasks/new`].sort(),
      );
      assert.ok(!mainBody(chooser.body).includes(s.other.id));

      // Current tasks carries both tasks; Decisions keeps its panel with its one
      // chooser even when the client has no decision yet, and the empty
      // categories render no heading or band at all.
      assert.ok(current.includes(`href="/tasks/${s.onlyTask.id}"`));
      assert.ok(current.includes(`href="/tasks/${s.projectTask.id}"`));
      const workItemsCard = sectionIn(work, "Work items");
      assert.match(workItemsCard, /No open work items\./);
      assert.deepEqual(
        anchorsOf(workItemsCard).filter((a) => a.label === "Add work item"),
        [{ label: "Add work item", href: `/new/work-item?client=${s.client.id}` }],
        "the Work items card carries the client's one scoped creation action",
      );
      const decisionsCard = sectionIn(meetingsStack, "Decisions");
      assert.deepEqual(
        anchorsOf(decisionsCard).filter((a) => a.label === "Add work item"),
        [],
        "the Decisions card carries no creation action",
      );
      assert.match(decisionsCard, /No decisions recorded yet\./);
      for (const empty of ["Open blockers", "Open questions", "Open follow-ups", "Open commitments", "Open waiting items"]) {
        assert.ok(!work.includes(`<h3>${empty}</h3>`), empty);
      }
      // An empty client draws no Open blockers card beside Current tasks.
      assert.ok(!work.includes('data-work-group="open-blockers"'), "no empty blockers card");
      const meetings = sectionIn(meetingsStack, "Meetings");
      assert.equal(anchorLabelled(meetings, "Add meeting").href, `/new/meeting?client=${s.client.id}`);
      const meetingChooser = await send(server.origin, anchorLabelled(meetings, "Add meeting").href);
      assert.deepEqual(
        anchorsOf(mainBody(meetingChooser.body))
          .filter((a) => a.label.includes("—"))
          .map((a) => a.href)
          .sort(),
        [`/engagements/${s.e1.id}/meetings/new`, `/engagements/${s.e2.id}/meetings/new`].sort(),
      );

      // The client's engagements, each with its own scoped new-project form.
      const engagements = sectionOf(page.body, "Engagements");
      assert.deepEqual(
        anchorsOf(engagements)
          .filter((a) => a.label === "Add project")
          .map((a) => a.href)
          .sort(),
        [`/engagements/${s.e1.id}/projects/new`, `/engagements/${s.e2.id}/projects/new`].sort(),
      );
      assert.equal(
        (engagements.match(/href="\/engagements\/[^"]*\/projects\/new" class="secondary-add ui-link"/g) ?? []).length,
        2,
        "each engagement's Add project is the quiet secondary action",
      );
      assert.equal((engagements.match(/class="secondary-add ui-link"/g) ?? []).length, 3, "the card's Add engagement and two Add projects");
      // The page's distinct creation destinations each occur once in main.
      const main = mainBody(page.body);
      for (const href of [
        `/clients/${s.client.id}/engagements/new`,
        `/new/task?client=${s.client.id}`,
        `/new/work-item?client=${s.client.id}`,
        `/new/meeting?client=${s.client.id}`,
      ]) {
        assert.equal((main.match(new RegExp(`<a href="${href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "g")) ?? []).length, 1, href);
      }
      // The client page's two filled actions are its Add task and its Add work
      // item. The Start timer dialog's own submit control lives in the closed
      // popover, so only the page's anchors carry a visible filled action.
      assert.equal((page.body.match(/<a [^>]*class="action-primary[^"]*"/g) ?? []).length, 2);
      const heroActions = new ClientPage(page.body).header!.actions.map((action) => action.label);
      assert.deepEqual(heroActions, ["Start timer", "Edit client"], "the client hero offers Start timer then Edit client");
    } finally {
      await server.close();
    }
  });

  it("follows the scoped creation links of an engagement and a project", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/engagements/${s.e1.id}`);

      // The engagement-only task appears once in the unassigned list and the P
      // task once in P's own list; each scope's creation controls sit in its own
      // header rather than in the body above the histories.
      const record = readRecord(page.body);
      const work = record.section("Work");
      const unassigned = record.group(work.element, "Tasks without a project");
      const projectGroup = record.projectGroup(work.element, s.project.id);
      assert.equal(page.body.split(`href="/tasks/${s.onlyTask.id}"`).length - 1, 1);
      assert.equal(page.body.split(`href="/tasks/${s.projectTask.id}"`).length - 1, 1);
      assert.deepEqual(unassigned.rows.map((row) => row.id), [s.onlyTask.id], "the unassigned list holds only the projectless task");
      assert.deepEqual(projectGroup.rows.map((row) => row.id), [s.projectTask.id], "the project group holds only its own task");
      // The engagement has no projectless work item, so that group is absent,
      // and the project's totals lead its populated history beneath its head.
      assert.deepEqual(
        record.groups(work.element).map((group) => group.title),
        ["Tasks without a project", `Project ${s.project.name}`, "Project totals", "Tasks"],
      );

      // Each scope's pair of actions names the exact scope, in its own header.
      assert.deepEqual(record.headerActions(work.element), [
        { label: "Add task", href: `/engagements/${s.e1.id}/tasks/new` },
        { label: "Add work item", href: `/engagements/${s.e1.id}/items/new` },
      ]);
      assert.deepEqual(record.groupHeaderActions(projectGroup.element), [
        { label: "Open project", href: `/projects/${s.project.id}` },
        { label: "Add task", href: `/projects/${s.project.id}/tasks/new` },
        { label: "Add work item", href: `/projects/${s.project.id}/items/new` },
      ]);
      assert.deepEqual(record.headerActions(record.section("Projects").element), [
        { label: "Add project", href: `/engagements/${s.e1.id}/projects/new` },
      ]);
      assert.deepEqual(record.headerActions(record.section("Meetings").element), [
        { label: "Add meeting", href: `/engagements/${s.e1.id}/meetings/new` },
        { label: "Import transcript", href: `/engagements/${s.e1.id}/transcripts/import` },
      ]);
      // Each creation and import destination appears once in the detail content.
      for (const href of [
        `/engagements/${s.e1.id}/projects/new`,
        `/engagements/${s.e1.id}/tasks/new`,
        `/engagements/${s.e1.id}/items/new`,
        `/engagements/${s.e1.id}/meetings/new`,
        `/engagements/${s.e1.id}/transcripts/import`,
        `/projects/${s.project.id}/tasks/new`,
        `/projects/${s.project.id}/items/new`,
      ]) {
        assert.equal(record.linksTo(href).length, 1, `${href} appears once`);
      }
      // The project's task form keeps the project preselected, read through the
      // form reader's own selected choice.
      const projectTaskForm = await send(server.origin, `/projects/${s.project.id}/tasks/new`);
      assert.equal(projectTaskForm.status, 200);
      const chosen = readForm(projectTaskForm.body)
        .control("projectId")
        ?.choices.find((choice) => choice.selected);
      assert.equal(chosen?.value, s.project.id, "the project chooser is preselected");

      // The project page keeps its own scoped creation and import destinations
      // in the panels that own them: each names this project's own scope.
      const projectRecord = readRecord((await send(server.origin, `/projects/${s.project.id}`)).body);
      const projectWork = projectRecord.section("Work");
      assert.deepEqual(
        projectRecord.headerActions(projectWork.element),
        [
          { label: "Add task", href: `/projects/${s.project.id}/tasks/new` },
          { label: "Add work item", href: `/projects/${s.project.id}/items/new` },
        ],
        "the project Work header groups its own Add task and Add work item",
      );
      const projectMeetingsSection = projectRecord.section("Meetings");
      assert.deepEqual(
        projectRecord.headerActions(projectMeetingsSection.element),
        [
          { label: "Add meeting", href: `/projects/${s.project.id}/meetings/new` },
          { label: "Import transcript", href: `/projects/${s.project.id}/transcripts/import` },
        ],
        "the project Meetings header groups its own Add meeting and Import transcript",
      );
      // Each destination occurs once in the project's content, ahead of the
      // history it creates into.
      for (const [href, historyHref] of [
        [`/projects/${s.project.id}/tasks/new`, `/tasks/${s.projectTask.id}`],
        [`/projects/${s.project.id}/items/new`, ""],
        [`/projects/${s.project.id}/meetings/new`, ""],
        [`/projects/${s.project.id}/transcripts/import`, ""],
      ] as const) {
        assert.equal(projectRecord.linksTo(href).length, 1, `${href} appears once in the project content`);
        if (historyHref !== "") {
          const action = projectRecord.page.withHref(href)[0];
          const row = projectRecord.page.withHref(historyHref)[0];
          assert.ok(projectRecord.order(action) < projectRecord.order(row), `${href} precedes its history`);
        }
      }
    } finally {
      await server.close();
    }
  });

  it("follows the client's own Add work item to its scoped chooser and work-item form", async () => {
    const server = await running();
    try {
      // Two clients own one engagement each, so the chooser can only offer the
      // requested client's own engagement.
      const acme = await server.store.createClient({ name: "Acme" });
      const growth = await server.store.createEngagement({ clientId: acme.id, name: "Growth", status: "active" });
      const birch = await server.store.createClient({ name: "Birch" });
      const delivery = await server.store.createEngagement({ clientId: birch.id, name: "Delivery", status: "active" });
      assert.equal(acme.id, "client-1");
      assert.equal(growth.id, "engagement-1");
      assert.equal(birch.id, "client-2");
      assert.equal(delivery.id, "engagement-2");

      const path = `/clients/${birch.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const workItems = read.section("work-items");
      assert.ok(workItems !== undefined, "the Work items card is drawn");
      assert.equal(workItems!.title, "Work items");
      assert.equal(readScopedHistorySwitch(read.page, workItems!.element, "closed").label, "Show closed 0");
      assert.equal(workItems!.link("Add work item")?.href, `/new/work-item?client=${birch.id}`);
      assert.equal(page.body.split(`href="/new/work-item?client=${birch.id}"`).length - 1, 1,
        "the scoped destination occurs once in the document");
      assert.equal(read.section("decisions")?.link("Add work item"), undefined);

      for (const theme of ["light", "dark"] as const) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 1366, theme }, async (view) => {
          const head = view.locator('[data-work-group="work-items"] [data-panel-head]');
          await head.scrollIntoViewIfNeeded();
          const add = head.getByRole("link", { name: "Add work item", exact: true });
          assert.equal(await add.count(), 1, `${theme}: the header carries the one Add work item`);
          const toggle = head.getByRole("switch", { name: /Show closed 0/ });
          assert.equal(await toggle.count(), 1, `${theme}: Show closed 0 sits in the header`);
          const switchBox = await renderedBox(toggle, `${theme} switch`);
          const addBox = await renderedBox(add, `${theme} add`);
          const headingBox = await renderedBox(head.locator("h2").first(), `${theme} heading`);
          assert.ok(switchBox.left <= addBox.left, `${theme}: the switch precedes the link`);
          assert.ok(Math.abs(switchBox.top - addBox.top) <= LAYOUT_EPSILON,
            `${theme}: the switch and the link share one row (${switchBox.top} vs ${addBox.top})`);
          assert.ok(switchBox.right <= addBox.left + LAYOUT_EPSILON,
            `${theme}: the controls never overlap`);
          assert.ok(
            Math.abs(headingBox.top + headingBox.height / 2 - (switchBox.top + switchBox.height / 2)) <= LAYOUT_EPSILON + 2,
            `${theme}: the icon, heading and both controls share one row at 1366 px`,
          );
          assert.ok(addBox.right <= 1366 + LAYOUT_EPSILON, `${theme}: the link stays in the viewport`);
          assert.ok(addBox.height >= 44 - LAYOUT_EPSILON, `${theme}: the link keeps a 44 px target`);
          const overflow = await view.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          assert.ok(overflow <= 0, `${theme}: no horizontal page overflow`);
        });
      }

      // Following the actual link opens the client's own chooser.
      let chooserBody = "";
      await browserFixture.withPage({ origin: server.origin, path }, { width: 1366, theme: "light" }, async (view) => {
        await view.locator('[data-work-group="work-items"] [data-panel-head]')
          .getByRole("link", { name: "Add work item", exact: true })
          .click();
        await view.waitForLoadState("load");
        const url = new URL(view.url());
        assert.equal(url.pathname, "/new/work-item", "the link opens the client-scoped chooser");
        assert.equal(url.searchParams.get("client"), birch.id, "the chooser keeps the client scope");
        chooserBody = await view.content();
      });
      const chooser = readChooser(chooserBody);
      assert.deepEqual(chooser.choices.map((one) => one.label), ["Birch — Delivery"],
        "the alone choice is Birch's own engagement");
      assert.deepEqual(chooser.choices.map((one) => one.href), [`/engagements/${delivery.id}/items/new`]);

      // Following that choice opens the engagement's own work item form.
      const formPage = await send(server.origin, chooser.choices[0]!.href);
      assert.equal(formPage.status, 200);
      const workRecord = readRecord(formPage.body);
      assert.equal(workRecord.title(), "New work item");
      const form = readForm(formPage.body);
      assert.deepEqual(
        form.groups.map((group) => group.legend),
        ["Work item details", "Placement"],
        "the form states its ordered legends",
      );
      assert.equal(form.submitLabel, "Create work item");
      assert.equal(form.method, "post");
      assert.equal(form.action, `/engagements/${delivery.id}/items/new`);
      assert.equal(form.groups[1]!.legend, "Placement");
    } finally {
      await server.close();
    }
  });

  it("sends an empty client's lists to its own new-engagement prerequisite", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Fresh" });
      const page = await send(server.origin, `/clients/${client.id}`);
      const engagements = sectionOf(page.body, "Engagements");
      // One compact line: the one Add engagement action beside the one
      // prerequisite sentence, and no second empty sentence beside them.
      assert.match(engagements, /Add an engagement before adding projects\./);
      assert.doesNotMatch(engagements, /No engagements yet\./);
      assert.equal(
        anchorsOf(engagements).filter((a) => a.label === "Add engagement")[0].href,
        `/clients/${client.id}/engagements/new`,
      );
      assert.equal(anchorsOf(engagements)[0].label, "Add engagement");
      assert.ok(engagements.indexOf("Add engagement") < engagements.indexOf("Add an engagement before adding projects."));
      assert.equal((engagements.match(/class="secondary-add ui-link"/g) ?? []).length, 1, "one quiet Add engagement in the Engagements card");
      // The Work and Meetings pairs offer their own client-restricted choosers
      // beside their own quiet empty sentences: Current tasks and Work items
      // each carry a filled Add action in their own header, Meetings carries its
      // one Add meeting and Decisions carries none.
      const emptyWork = clientWorkFragment(mainBody(page.body));
      assert.match(sectionIn(clientWorkFragment(mainBody(page.body)), "Current tasks"), /No current tasks\./);
      assert.match(sectionIn(clientWorkFragment(mainBody(page.body)), "Work items"), /No open work items\./);
      assert.equal(
        emptyWork.split('class="action-primary primary-add ui-link"').length - 1,
        2,
        "one Add task and one Add work item in the Work stack",
      );
      assert.equal(
        anchorLabelled(sectionIn(emptyWork, "Work items"), "Add work item").href,
        `/new/work-item?client=${client.id}`,
      );
      const emptyMeetings = clientMeetingFragment(mainBody(page.body));
      assert.equal(
        (emptyMeetings.match(/class="secondary-add ui-link"/g) ?? []).length,
        1,
        "one Add meeting in the Meetings stack and no work-item action",
      );
      assert.equal(
        anchorLabelled(sectionIn(emptyMeetings, "Meetings"), "Add meeting").href,
        `/new/meeting?client=${client.id}`,
      );
      assert.deepEqual(
        anchorsOf(sectionIn(emptyMeetings, "Decisions")).filter((a) => a.label === "Add work item"),
        [],
        "Decisions offers no creation action",
      );
      assert.match(sectionIn(emptyMeetings, "Meetings"), /No meetings recorded yet\./);
      assert.match(sectionIn(emptyMeetings, "Decisions"), /No decisions recorded yet\./);
      // The client page's two filled actions are its Add task and Add work item;
      // the timer dialog's own submit control sits in the closed popover rather
      // than in the flow.
      assert.equal((page.body.match(/<a [^>]*class="action-primary[^"]*"/g) ?? []).length, 2);

      // The task, item and meeting choosers offer that same client prerequisite.
      for (const [path, label] of [
        [`/new/task?client=${client.id}`, "Add an engagement for Fresh"],
        [`/new/work-item?client=${client.id}`, "Add an engagement for Fresh"],
        [`/new/meeting?client=${client.id}`, "Add an engagement for Fresh"],
      ] as const) {
        const chooser = await send(server.origin, path);
        assert.equal(chooser.status, 200, path);
        assert.match(chooser.body, /Add an engagement before adding work\./);
        assert.equal(anchorLabelled(mainBody(chooser.body), label).href, `/clients/${client.id}/engagements/new`, path);
      }
      assert.ok(!page.body.includes("/engagements//"));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: one readable detail per record", () => {
  it("shows only the nonblank profile facts, escaped, in field order", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({
        name: "Acme & Co",
        background: "Tax <2027>",
        contacts: "Sam",
        stakeholders: "",
        requirements: "   ",
        objectives: "",
      });
      const page = await send(server.origin, `/clients/${client.id}`);
      const main = mainBody(page.body);
      // One main heading carries the literal stored name, escaped once.
      assert.equal((main.match(/<h1>/g) ?? []).length, 1);
      assert.equal(unescapeHtml(/<h1>([\s\S]*?)<\/h1>/.exec(main)![1]), "Acme & Co");
      assert.ok(main.includes("Acme &amp; Co"));
      // One Active status and the visible engagement count in the header; the
      // one Client board destination is the last entry of the jump bar.
      const header = clientHeaderOf(main);
      assert.equal(header.split(statusBadge("active")).length - 1, 1, "one Active status");
      assert.match(header, new RegExp(`${escapeHtml("0 visible engagements")}`));
      assert.equal(anchorLabelled(header, "Edit client").href, `/clients/${client.id}/edit`);
      assert.equal(anchorLabelled(main, "Client board").href, `/clients/${client.id}/kanban`);

      // Profile is exactly Background then Contacts, escaped, no Name fact,
      // and the always-present Hourly rate row leads it with the unset value.
      const profile = sectionOf(page.body, "Profile");
      assert.equal(profile.split("<h2>").length - 1, 1, "Profile has one heading");
      assert.doesNotMatch(profile, /<dt>Name<\/dt>/, "Name is not a profile fact");
      const profilePage = new ClientPage(page.body);
      assert.equal(profilePage.profileRate?.label, "Hourly rate");
      assert.equal(profilePage.profileRate?.value, "Not set");
      assert.equal(profilePage.profileRate?.leadsFacts, true, "the rate row leads Background and Contacts");
      assert.equal(profilePage.profileRate?.state, "unset");
      const labels = [...profile.matchAll(/<dt>([\s\S]*?)<\/dt>/g)].map((m) => unescapeHtml(m[1]));
      assert.deepEqual(labels, ["Background", "Contacts"]);
      assert.ok(profile.includes(escapeHtml("Tax <2027>")), "the background is escaped");
      assert.ok(!profile.includes("Tax <2027>"));
      assert.doesNotMatch(profile, /Stakeholders|Requirements|Objectives|Status/);
      // Meetings is one section with one heading.
      assert.equal(sectionOf(page.body, "Meetings").split("<h2>").length - 1, 1);
      assert.match(sectionIn(clientWorkFragment(mainBody(page.body)), "Current tasks"), /No current tasks\./);

      // The shell's Location chain and shortcuts are the parent navigation.
      const location = page.body.slice(page.body.indexOf('aria-label="Location"'));
      const crumbs = location.slice(0, location.indexOf("</nav>"));
      assert.match(crumbs, new RegExp(`href="/clients/${client.id}"`), "the Location chain links the client");
      assert.match(page.body, new RegExp(`<nav class="client-shortcuts" aria-label="Client shortcuts">[\\s\\S]*href="/clients/${client.id}"`));
    } finally {
      await server.close();
    }
  });

  it("marks every rendered engagement row with its own stored id", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/clients/${s.client.id}`);
      const engagements = sectionOf(page.body, "Engagements");
      // Each row states the engagement it belongs to where it is rendered, so
      // no reader has to infer the scope from the row's position or name.
      for (const engagement of [s.e1, s.e2]) {
        const row = rowFor(engagements, `/engagements/${engagement.id}`);
        assert.ok(
          row.includes(`data-engagement-id="${engagement.id}"`),
          `the ${engagement.id} row carries its own id`,
        );
        // No rendered row can have an empty project destination.
        const add = anchorLabelled(row, "Add project");
        assert.match(add.href, /^\/engagements\/[^"/]+\/projects\/new$/);
      }
      // The archived client's page renders no engagement row at all, so the row
      // renderer never needs an archive branch.
      await server.store.setArchived("client", s.client.id, true);
      const hidden = await send(server.origin, `/clients/${s.client.id}`);
      assert.ok(!mainBody(hidden.body).includes("data-engagement-id"), "no rows on an archived client");
      assert.ok(
        !mainBody(hidden.body).includes("/projects/new"),
        "an archived client offers no project destination",
      );
    } finally {
      await server.close();
    }
  });

  it("keeps two same-name engagements' projects, tallies and create links separate", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Twice" });
      const first = await server.store.createEngagement({ clientId: client.id, name: "Identical", status: "active" });
      const second = await server.store.createEngagement({ clientId: client.id, name: "Identical", status: "planned" });
      const firstProject = await server.store.createProject({ engagementId: first.id, name: "First project" });
      const secondProject = await server.store.createProject({ engagementId: second.id, name: "Second project" });
      await server.store.createTask({ clientId: client.id, engagementId: first.id, title: "First task", status: "waiting" });
      await server.store.createTask({ clientId: client.id, engagementId: second.id, title: "Second task", status: "open" });
      await server.store.createTask({ clientId: client.id, engagementId: second.id, title: "Third task", status: "open" });

      const reply = await send(server.origin, `/clients/${client.id}`);
      const read = new ClientPage(reply.body);
      // Locate each engagement by its own stored id, never by its name.
      assert.deepEqual(read.engagements.map((row) => row.id), [first.id, second.id]);
      const firstRow = read.engagement(first.id);
      const secondRow = read.engagement(second.id);
      assert.ok(firstRow !== undefined && secondRow !== undefined);
      assert.equal(firstRow.name, "Identical");
      assert.equal(secondRow.name, "Identical");
      // Each row's own title link points at that row's own detail page.
      assert.equal(firstRow.href, `/engagements/${first.id}`);
      assert.equal(secondRow.href, `/engagements/${second.id}`);
      // Each row's project belongs to that id only.
      assert.deepEqual(firstRow.projects.map((project) => project.name), ["First project"]);
      assert.deepEqual(secondRow.projects.map((project) => project.name), ["Second project"]);
      assert.equal(firstRow.project(firstProject.id)?.href, `/projects/${firstProject.id}`);
      assert.equal(firstRow.project(secondProject.id), undefined);
      assert.equal(secondRow.project(secondProject.id)?.href, `/projects/${secondProject.id}`);
      assert.equal(secondRow.project(firstProject.id), undefined);
      // Each row's own tally, in workflow order, zero counts included.
      assert.deepEqual(firstRow.tally.map((row) => row.count), [0, 0, 1, 0]);
      assert.deepEqual(firstRow.tally.map((row) => row.wording), ["Open", "In progress", "Waiting", "Done"]);
      assert.deepEqual(secondRow.tally.map((row) => row.count), [2, 0, 0, 0]);
      // Each row's only Add project is its own destination.
      assert.equal(firstRow.addProject?.href, `/engagements/${first.id}/projects/new`);
      assert.equal(secondRow.addProject?.href, `/engagements/${second.id}/projects/new`);
      // And each engagement's stored status is its own.
      assert.equal(firstRow.status, "Active");
      assert.equal(secondRow.status, "Planned");
      // The labelled tally is printed once per row, at the row's own site,
      // beside that row's own project card counts.
      assert.deepEqual(firstRow.tallyLabels, ["Engagement task counts"]);
      assert.deepEqual(secondRow.tallyLabels, ["Engagement task counts"]);
      // Each project card words its own four counts under its own label.
      assert.deepEqual(firstRow.project(firstProject.id)?.counts.map((row) => row.count), [0, 0, 0, 0]);
      assert.deepEqual(firstRow.project(firstProject.id)?.counts.map((row) => row.wording), [
        "Open",
        "In progress",
        "Waiting",
        "Done",
      ]);
    } finally {
      await server.close();
    }
  });

  it("offers each distinct creation destination exactly once in main", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/clients/${s.client.id}`);
      const main = mainBody(page.body);
      const count = (hrefSuffix: string) => main.split(hrefSuffix).length - 1;
      assert.equal(count(`/clients/${s.client.id}/engagements/new`), 1, "one Add engagement");
      for (const engagement of [s.e1, s.e2]) {
        assert.equal(count(`/engagements/${engagement.id}/projects/new`), 1, `one Add project for ${engagement.id}`);
      }
      assert.equal(count(`/new/task?client=${s.client.id}`), 1, "one client Add task");
      assert.equal(count(`/new/work-item?client=${s.client.id}`), 1, "one client Add work item");
      assert.equal(count(`/new/meeting?client=${s.client.id}`), 1, "one client Add meeting");
      // The three client choosers open the client's own eligible choices: one
      // destination per visible engagement, and never the sibling client's.
      for (const kind of ["task", "work-item", "meeting"]) {
        const chooser = await send(server.origin, `/new/${kind}?client=${s.client.id}`);
        assert.equal(chooser.status, 200, kind);
        const choices = anchorsOf(mainBody(chooser.body)).filter((a) => a.label.includes("\u2014"));
        const family = kind === "work-item" ? "items" : `${kind}s`;
        assert.deepEqual(
          choices.map((a) => a.href).sort(),
          [`/engagements/${s.e1.id}/${family}/new`, `/engagements/${s.e2.id}/${family}/new`].sort(),
          `${kind} chooser offers this client's engagements`,
        );
        assert.ok(!mainBody(chooser.body).includes(s.other.id), `${kind} chooser excludes the sibling client`);
      }
    } finally {
      await server.close();
    }
  });

  it("keeps a long stored title wrapping inside its sections and rows", async () => {
    const server = await running();
    try {
      const long = "A ".repeat(1) + "Very long client name ".repeat(8);
      const client = await server.store.createClient({ name: long });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: `${long} engagement`,
        status: "active",
      });
      const project = await server.store.createProject({ engagementId: engagement.id, name: `${long} project` });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Long ".repeat(10),
        status: "open",
      });
      await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Meeting ".repeat(10),
        date: "2028-02-01",
      });
      for (const path of [`/clients/${client.id}`, `/engagements/${engagement.id}`, `/projects/${project.id}`]) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, path);
        // The record name is the one main heading, escaped and unbroken in the
        // markup so the sheet can wrap it.
        assert.equal((mainBody(reply.body).match(/<h1>/g) ?? []).length, 1, path);
        // Every section still renders in the documented order.
        assert.ok(sectionHeadings(reply.body).length > 0, path);
        // The sheet lets every long value wrap: no nowrap on page content.
        const style = /\.hierarchy-detail \.engagement-content\{([^}]*)\}/.exec(UI_STYLE);
        assert.ok(style !== null, "the hierarchy composition rule is present");
        assert.match(style[1], /overflow-wrap:anywhere/);
      }
      // The long title still wraps inside a work row, whose trailing pencil
      // keeps its own track and names the record it edits.
      const clientPage = await send(server.origin, `/clients/${client.id}`);
      const work = clientWorkFragment(mainBody(clientPage.body));
      const row = work.slice(work.indexOf('<li class="row">'));
      assert.match(row, /class="row-content"/);
      assert.match(row, /class="pencil-edit ui-link"/);
      assert.match(row, /<span class="visually-hidden">Edit /);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: one readable detail per record", () => {
  it("names each client row's Edit control with its own escaped record title", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Escaping & Co" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        status: "active",
      });
      // A title carrying an HTML metacharacter: the visible link text and the
      // Edit control's accessible name both have to escape it once.
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Task <review> & plan",
        status: "open",
      });
      const item = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Decision <now> & then",
        kind: "decision",
        state: "open",
      });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff <1> & 2",
        date: "2028-02-01",
      });

      const page = await send(server.origin, `/clients/${client.id}`);
      const work = clientWorkFragment(mainBody(page.body));
      const meetings = clientMeetingFragment(mainBody(page.body));

      // Each Edit anchor is located by its own destination, and its accessible
      // name is the quiet `Edit` plus the row's own stored title. The open
      // decision row sits in the Decisions card of the Meetings stack.
      for (const [fragment, href, title] of [
        [work, `/tasks/${task.id}/edit`, "Task <review> & plan"],
        [meetings, `/items/${item.id}/edit`, "Decision <now> & then"],
        [meetings, `/meetings/${meeting.id}/edit`, "Kickoff <1> & 2"],
      ] as const) {
        const edit = anchorsOf(fragment).filter((a) => a.href === href);
        assert.equal(edit.length, 1, `one Edit anchor for ${href}`);
        assert.equal(edit[0].label, `Edit ${title}`, `${href} names its own record`);
        // Each control carries its record's name in one visually hidden span,
        // escaped once: the compact rows word it after a visible `Edit`, the
        // meeting pencil puts the whole `Edit <name>` there beside its glyph.
        const row = fragment.slice(fragment.indexOf(`href="${href}"`) - 1);
        const markup = row.slice(0, row.indexOf("</li>"));
        assert.ok(
          markup.includes(`<span class="visually-hidden">Edit ${escapeHtml(title)}</span>`) ||
            markup.includes(`Edit<span class="visually-hidden"> ${escapeHtml(title)}</span>`),
          `${href} carries its own visually hidden name`,
        );
      }
      // The escaped metacharacter never reaches the markup raw.
      assert.ok(work.includes(escapeHtml("Task <review> & plan")));
      assert.ok(!work.includes("Task <review> & plan"));
      assert.ok(meetings.includes(escapeHtml("Decision <now> & then")));
      assert.ok(!work.includes(escapeHtml("Decision <now> & then")));
      assert.ok(meetings.includes(escapeHtml("Kickoff <1> & 2")));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: human counts, dates and status badges", () => {
  it("groups one populated project's labelled tally and its header actions around its own histories", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Pricing",
        objectives: "Prepare launch",
        status: "active",
      });
      assert.equal(project.id, "project-1", "the isolated project is project-1");
      const draft = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Draft",
        status: "open",
      });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Second open",
        status: "open",
      });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Progress",
        status: "in_progress",
      });
      const finished = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Finished",
        status: "done",
      });
      const access = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        kind: "commitment",
        title: "Access",
        state: "open",
      });
      const signoff = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        kind: "commitment",
        title: "Sign-off",
        state: "closed",
      });
      const kickoff = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Kickoff",
        date: "2026-12-03",
      });

      const page = await send(server.origin, "/projects/project-1");
      assert.equal(page.status, 200, "the project name opens the project");
      const record = readRecord(page.body);
      // The page opens on its four labelled panels in reading order.
      assert.deepEqual(
        record.sectionTitles(),
        ["Details", "Work", "Meetings", "Record management"],
        "the project page shows its four panels in order",
      );
      const details = record.section("Details");
      // D1: four labelled count-and-caption pairs, in workflow order, beside the
      // project's own open-item sentence.
      const tally = record.tally(details.element);
      assert.deepEqual(
        tally.pairs.map((pair) => [pair.count, pair.label, pair.status, pair.tone]),
        [
          [2, "Open", "open", "neutral"],
          [1, "In progress", "in_progress", "info"],
          [0, "Waiting", "waiting", "warning"],
          [1, "Done", "done", "success"],
        ],
        "the project tally counts its own work, in order, with each spoken status and tone",
      );
      assert.equal(tally.openItems, "1 open work item", "the one open work item is counted once");
      // The tally is read once in the project content, in Details, and each
      // destination it names occurs once too.
      assert.equal(record.page.having("data-count-scope", "project").length, 1, "one project tally");
      assert.equal(
        record.page.having("data-tally", "open-items").length,
        1,
        "one open work-item sentence",
      );

      // D2: one compact group in each header, in the order the panel offers them.
      const work = record.section("Work");
      assert.deepEqual(
        record.headerActions(work.element).map((action) => [action.label, action.href]),
        [
          ["Add task", "/projects/project-1/tasks/new"],
          ["Add work item", "/projects/project-1/items/new"],
        ],
        "Work groups Add task then Add work item",
      );
      const meetings = record.section("Meetings");
      assert.deepEqual(
        record.headerActions(meetings.element).map((action) => [action.label, action.href]),
        [
          ["Add meeting", "/projects/project-1/meetings/new"],
          ["Import transcript", "/projects/project-1/transcripts/import"],
        ],
        "Meetings groups Add meeting then Import transcript",
      );
      for (const href of [
        "/projects/project-1/tasks/new",
        "/projects/project-1/items/new",
        "/projects/project-1/meetings/new",
        "/projects/project-1/transcripts/import",
      ]) {
        assert.equal(record.linksTo(href).length, 1, `${href} appears once in the project content`);
      }

      // D3: Tasks aligned with Draft, Work items aligned with Access then
      // Sign-off, each history after its own header's actions.
      assert.deepEqual(
        record.groups(work.element).map((group) => group.title),
        ["Tasks", "Work items"],
        "the histories follow under their own subgroup headings",
      );
      // On arrival only the active records are listed. The done task and the
      // closed item are counted by their own switches and revealed by the
      // remembered choice, in their own family's history.
      const tasksGroup = record.group(work.element, "Tasks");
      assert.deepEqual(
        tasksGroup.rows.map((row) => row.title),
        ["Draft", "Second open", "Progress"],
        "Tasks lists the active tasks of this project in stored order",
      );
      const items = record.group(work.element, "Work items");
      assert.deepEqual(
        items.rows.map((row) => row.title),
        ["Access"],
        "Work items lists the open item; the closed one waits behind its switch",
      );
      assert.equal(items.rows[0].detailHref, `/items/${access.id}`);
      const doneSwitch = readScopedHistorySwitch(record.page, tasksGroup.element, "done");
      assert.equal(doneSwitch.label, "Show done 1", "the done task is counted behind Show done");
      assert.equal(doneSwitch.enabled, false, "Show done starts off");
      const closedSwitch = readScopedHistorySwitch(record.page, items.element, "closed");
      assert.equal(closedSwitch.label, "Show closed 1", "the closed item is counted behind Show closed");
      assert.equal(closedSwitch.enabled, false, "Show closed starts off");
      const shown = readRecord(
        (
          await send(
            server.origin,
            "/projects/project-1",
            undefined,
            "devmesh_show_done=1; devmesh_show_closed=1",
          )
        ).body,
      );
      const shownWork = shown.section("Work");
      assert.equal(
        readScopedHistorySwitch(shown.page, shown.group(shownWork.element, "Tasks").element, "done").enabled,
        true,
        "the remembered done choice turns Show done on",
      );
      assert.deepEqual(
        shown.revealedRows(shown.group(shownWork.element, "Tasks").element).map((row) => row.title),
        ["Finished"],
        "the done task is revealed in its family's history",
      );
      assert.deepEqual(
        shown.revealedRows(shown.group(shownWork.element, "Work items").element).map((row) => row.title),
        ["Sign-off"],
        "the closed item is revealed in its own family's history",
      );
      const signoffRow = shown.revealedRows(shown.group(shownWork.element, "Work items").element)[0];
      assert.equal(signoffRow?.detailHref, `/items/${signoff.id}`);
      assert.equal(signoffRow?.editHref, `/items/${signoff.id}/edit`);

      // D3 layout: the Work heading, each history's own heading and the Draft,
      // Access and Sign-off rows all begin and end at one inset from the Work
      // card's edges, in both themes at the laptop and the phone width. The
      // insets are measured in Chromium on the rendered elements, so restoring
      // the base Work layout — the wider card gutter on the heading with the
      // narrower row gutter beneath it — fails here without naming a spacing value.
      const draftEdge = record.rowTitleElement(draft.id);
      const kickoffEdge = record.rowTitleElement(kickoff.id);
      assert.ok(draftEdge !== undefined && kickoffEdge !== undefined, "both the Draft and Kickoff rows draw their titles");
      await atEachViewportWith(
        server.origin,
        "/projects/project-1",
        [["devmesh_show_closed", "1"]],
        async (view, width, theme, at) => {
        const workPanel = recordPanel(view, "Work");
        const meetingsPanel = recordPanel(view, "Meetings");
        assert.equal(await workPanel.count(), 1, `${at}: the page draws its Work panel once`);
        assert.equal(await meetingsPanel.count(), 1, `${at}: the page draws its Meetings panel once`);
        // The Work card's own header is the alignment reference: its icon tile,
        // heading and actions sit inside the one inset the header owns.
        const workHeading = workPanel.locator(":scope > [data-panel-head]");
        assert.equal(await workHeading.count(), 1, `${at}: the Work card draws its own header`);
        const tasksHeading = view.locator('[data-work-family="tasks"] h2').first();
        const itemsHeading = view.locator('[data-work-family="work-items"] h2').first();
        const reference = await accumulatedInlineEdges(workHeading, workPanel, `${at} Work heading`);
        assert.ok(reference.start > 0 && reference.end > 0, `${at}: the Work heading keeps a gutter from both edges`);
        assert.ok(Math.abs(reference.end - reference.start) <= LAYOUT_EPSILON,
          `${at}: the Work heading's gutter is symmetric (${reference.start} vs ${reference.end})`);
        const edges: (readonly [string, Locator])[] = [
          ["the Tasks heading", tasksHeading],
          ["the Work items heading", itemsHeading],
          ["the Draft row", rowTitle(view, draft.id)],
          ["the Access row", rowTitle(view, access.id)],
          ["the Sign-off row", rowTitle(view, signoff.id)],
        ];
        for (const [name, element] of edges) {
          assert.equal(await element.count(), 1, `${at}: ${name} is drawn once`);
          const measured = await accumulatedInlineEdges(element, workPanel, `${at} ${name}`);
          assertEdgesEqual(measured, reference, `${at}: ${name} begins and ends at the Work content edge`);
        }
        const kickoffEdges = await accumulatedInlineEdges(rowTitle(view, kickoff.id), meetingsPanel, `${at} Kickoff`);
        const draftEdges = await accumulatedInlineEdges(rowTitle(view, draft.id), workPanel, `${at} Draft`);
        assertEdgesEqual(kickoffEdges, draftEdges, `${at}: Kickoff begins and ends at the Meetings content edge, as Draft does in Work`);
        },
      );
      // D2: the meeting row carries its own dated tile, the linked title, the
      // readable date and its edit control; D3: Finished closes Tasks before the
      // Work items heading, and Access opens Work items after it.
      const meetingRow = record.row(kickoff.id);
      assert.equal(meetingRow.datetime, "2026-12-03", "the Kickoff row carries its stored date");
      assert.ok(
        meetingRow.text.includes("Thu 3 Dec 2026"),
        "the Kickoff row words its date readably beside the tile",
      );
      assert.equal(meetingRow.detailHref, `/meetings/${kickoff.id}`, "Kickoff links to its record");
      assert.equal(meetingRow.editHref, `/meetings/${kickoff.id}/edit`, "Kickoff links to its edit form");
      const finishedRow = shown.revealedRows(shown.section("Work").element).find((row) => row.id === finished.id);
      assert.equal(finishedRow?.title, "Finished", "the done task keeps its own revealed row");
      // D3: the final task of a populated history closes without a bottom rule,
      // and the Work items section that follows supplies the one visible divider
      // between them. The final row is read in its real last-child state and the
      // section through the sheet each width and theme applies, so restoring the
      // duplicate bottom border on the last row fails here.
      // The active task list closes with its last active row without a second
      // bottom rule, and the Work items family that follows supplies the one
      // visible divider between the families. The revealed done task sits in
      // its own history inside the Tasks family, ahead of the Work items one.
      await atEachViewport(server.origin, "/projects/project-1", async (view, width, theme, at) => {
        const tasksSection = view.locator('[data-work-family="tasks"]').first();
        const itemsSection = view.locator('[data-work-family="work-items"]').first();
        assert.equal(await tasksSection.count(), 1, `${at}: the Tasks family is drawn`);
        assert.equal(await itemsSection.count(), 1, `${at}: the Work items family is drawn`);
        const sectionCss = await computedStyle(itemsSection, ["border-top-width", "border-top-style"]);
        assert.ok(
          computedPixel(sectionCss["border-top-width"]!, `${at} Work items top border`) > 0 &&
            sectionCss["border-top-style"] === "solid",
          `${at}: the Work items family supplies the single top divider after Tasks`,
        );
        assert.ok(await precedes(tasksSection, itemsSection), `${at}: Tasks precedes Work items`);
        const lastActive = view.locator('[data-work-family="tasks"] [data-row-content][data-record-id="task-3"]');
        assert.equal(await lastActive.count(), 1, `${at}: the Progress row is drawn`);
        const lastRow = lastActive.locator("xpath=ancestor::li[1]");
        assert.ok(
          await lastRow.evaluate((element) => element === element.parentElement?.lastElementChild),
          `${at}: Progress closes the active Tasks list`,
        );
        const rowCss = await computedStyle(lastRow, ["border-bottom-width"]);
        assert.equal(
          computedPixel(rowCss["border-bottom-width"]!, `${at} Progress bottom border`),
          0,
          `${at}: the last active row draws no bottom divider of its own`,
        );
        const firstItem = itemsSection.locator('[data-row-content]').first();
        assert.equal(await firstItem.getAttribute("data-record-id"), access.id, `${at}: Access opens Work items`);
        assert.ok(await precedes(itemsSection, rowTitle(view, access.id)), `${at}: Access follows the Work items heading`);
      });
      assert.ok(
        shown.order(shown.rowTitleElement(finished.id)!) <
          shown.order(shown.group(shown.section("Work").element, "Work items").element),
        "the revealed done task precedes the Work items heading",
      );
      assert.ok(
        record.order(record.rowTitleElement(access.id)!) > record.order(items.element),
        "Access follows the Work items heading",
      );

      const workGroup = record.page
        .within(work.element, "data-header-actions")
        .find((element) => element.ancestors.every((ancestor) => ancestor.tag !== "section" || ancestor === work.element))!;
      assert.ok(
        record.order(workGroup) < record.order(items.element),
        "the Work header's actions precede the histories",
      );
      const meetingGroup = record.page
        .within(meetings.element, "data-header-actions")
        .find((element) => element.ancestors.every((ancestor) => ancestor.tag !== "section" || ancestor === meetings.element))!;
      assert.ok(
        record.order(meetingGroup) < record.order(record.rowTitleElement(kickoff.id)!),
        "the Meetings header's actions precede its history",
      );
    } finally {
      await server.close();
    }
  });

  it("words each scope's tally number-first, with singular and zero forms", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Second open task",
        status: "open",
      });
      await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        projectId: s.project.id,
        title: "Progress task",
        status: "in_progress",
      });
      await server.store.createItem({
        clientId: s.client.id,
        engagementId: s.e1.id,
        projectId: s.project.id,
        kind: "blocker",
        title: "Open blocker",
        state: "open",
      });

      // The engagement's tally leads Work, counted once across both scopes; the
      // Details panel keeps its objectives alone and shows no tally at all.
      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const record = readRecord(engagement.body);
      const workTally = record.tally(record.section("Work").element);
      assert.deepEqual(workTally.pairs.map((pair) => [pair.count, pair.label]), [
        [3, "Open"],
        [1, "In progress"],
        [0, "Waiting"],
        [0, "Done"],
      ], "the engagement tally counts its projectless and project work once");
      assert.equal(workTally.openItems, "1 open work item");
      assert.deepEqual(
        record.tally(record.section("Details").element).pairs,
        [],
        "Details no longer carries a tally",
      );
      // The tally block carries no creation action of its own; the scope's own
      // Add actions live in the panel header, once each.
      const tallyBlock = record
        .parts(record.section("Work").element)
        .find((part) => part.kind === "tally" && part.scope === "")!.element;
      assert.deepEqual(record.page.links(tallyBlock), [], "the tally block holds no action");
      assert.deepEqual(
        record.headerActions(record.section("Work").element).map((action) => action.label),
        ["Add task", "Add work item"],
      );

      // The standalone project page keeps its own labelled tally in Details,
      // independent of the engagement's: a number over each written status, in
      // workflow order, plus its own open work-item sentence.
      const project = await send(server.origin, `/projects/${s.project.id}`);
      const projectRecord = readRecord(project.body);
      const projectTally = projectRecord.tally(projectRecord.section("Details").element);
      assert.deepEqual(
        projectTally.pairs.map((pair) => [pair.count, pair.label]),
        [
          [1, "Open"],
          [1, "In progress"],
          [0, "Waiting"],
          [0, "Done"],
        ],
        "the project tally counts only its own work, zeroes included",
      );
      assert.deepEqual(
        projectTally.pairs.map((pair) => [pair.status, pair.tone]),
        [
          ["open", "neutral"],
          ["in_progress", "info"],
          ["waiting", "warning"],
          ["done", "success"],
        ],
        "each written status keeps its own semantic tone",
      );
      assert.equal(projectTally.openItems, "1 open work item");

      // A sibling engagement's tally is its own, all zero and each shown.
      const empty = await server.store.createEngagement({ clientId: s.client.id, name: "Bare" });
      const bare = await send(server.origin, `/engagements/${empty.id}`);
      const bareRecord = readRecord(bare.body);
      const bareTally = bareRecord.tally(bareRecord.section("Work").element);
      assert.deepEqual(bareTally.pairs.map((pair) => pair.count), [0, 0, 0, 0]);
      assert.deepEqual(bareTally.pairs.map((pair) => pair.label), ["Open", "In progress", "Waiting", "Done"]);
      assert.equal(bareTally.openItems, "0 open work items");
    } finally {
      await server.close();
    }
  });

  it("shows the identical on-hold badge and readable dates", async () => {
    const server = await running();
    const restore = withSystemClock(fixedClock());
    try {
      const s = await seed(server.store);
      await server.store.updateEngagement(s.e1.id, { status: "on_hold" });
      await server.store.updateProject(s.project.id, { status: "on_hold" });
      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const project = await send(server.origin, `/projects/${s.project.id}`);
      const badge = statusBadge("on_hold");
      assert.ok(mainBody(engagement.body).includes(badge), "the engagement summary and list use the shared badge");
      assert.ok(mainBody(project.body).includes(badge), "the project summary and list use the shared badge");
      assert.ok(!engagement.body.includes("on_hold\">"), "no raw stored token is shown as text");

      // An actual due date renders as a readable `time`, and a date-shaped owner
      // stays plain text beside it.
      const dated = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Dated task",
        owner: "2028-04-01",
        dueDate: "2028-03-08",
      });
      const soon = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Soon task",
        dueDate: "2028-03-08",
      });
      const later = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Later task",
        dueDate: "2028-03-09",
      });
      // A waiting task dated inside the window keeps its own amber workflow
      // chip beside a separate Due soon urgency line.
      const waiting = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Waiting task",
        status: "waiting",
        owner: "Sam",
        dueDate: "2028-03-05",
      });
      const page = await send(server.origin, `/clients/${s.client.id}`);
      const client = new ClientPage(page.body);
      const rowOf = (id: string): ClientRow => {
        const found = client.tasks.find((one) => one.id === id);
        assert.ok(found !== undefined, `the Current tasks panel lists ${id}`);
        return found;
      };

      const datedRow = rowOf(dated.id);
      assert.equal(datedRow.title, "Dated task");
      assert.equal(datedRow.href, `/tasks/${dated.id}`);
      assert.equal(datedRow.datetime, "2028-03-08", "the stored calendar day is machine-readable");
      assert.equal(datedRow.date, "Wed 8 Mar 2028", "and reads as an English written date");
      assert.equal(datedRow.owner, "2028-04-01", "a date-shaped owner is shown as plain text");
      assert.notEqual(datedRow.ownerInitials, "", "the owner keeps its decorative initials");
      assert.equal(datedRow.urgency, "Due soon", "+7 days is the last day of the window");

      // Days seven and eight keep their distinction: only +7 earns an urgency.
      assert.equal(rowOf(soon.id).urgency, "Due soon");
      assert.equal(rowOf(later.id).urgency, "", "+8 days is unmarked");

      // The waiting task states its workflow status and its deadline apart.
      const waitingRow = rowOf(waiting.id);
      assert.deepEqual(waitingRow.statusBadge, { word: "Waiting", tone: "warning" }, "Waiting keeps its amber chip");
      assert.equal(waitingRow.date, "Sun 5 Mar 2028");
      assert.equal(waitingRow.datetime, "2028-03-05");
      assert.equal(waitingRow.urgency, "Due soon", "its deadline states its own urgency line");
      assert.equal(waitingRow.priority, "Normal", "the row still prints its stored priority word");

      // The profile's urgency line paints the information ink, while the general
      // work-row rule for engagement and project histories keeps the warning one.
      // Both are measured in Chromium at the laptop width in both themes: the
      // Waiting task's own status chip reads the warning ink, its Due soon line
      // reads the information ink, and a work row in the project history keeps
      // the warning ink for the same Due soon urgency.
      const projectWaiting = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        projectId: s.project.id,
        title: "Project waiting task",
        status: "waiting",
        dueDate: "2028-03-05",
      });
      for (const theme of ["light", "dark"] as const) {
        await browserFixture.withPage(
          { origin: server.origin, path: `/clients/${s.client.id}` },
          { width: 1366, theme },
          async (view) => {
            const tokens = await computedTokens(view, ["--warning-text", "--info-text"]);
            const warning = tokens.colors["--warning-text"];
            const info = tokens.colors["--info-text"];
            assert.ok(warning !== undefined && info !== undefined, `${theme}: the theme resolves both inks`);
            assert.ok(!sameComputedColor(warning!, info!), `${theme}: the two inks stay distinct`);
            const row = view.locator(`[data-row-content][data-record-id="${waiting.id}"]`);
            assert.equal(await row.count(), 1, `${theme}: the profile lists the waiting task`);
            const badge = row.locator('[data-fact="status"] [data-tone]').first();
            assert.equal((await badge.innerText()).trim(), "Waiting", `${theme}: the chip words its status`);
            assert.equal(await badge.getAttribute("data-tone"), "warning", `${theme}: the chip keeps its warning tone`);
            const badgeInk = (await computedStyle(badge, ["color"]))["color"];
            assert.ok(sameComputedColor(badgeInk!, warning!), `${theme}: the Waiting chip takes the warning ink`);
            const urgencyLine = row.locator('[data-fact="urgency"]').first();
            assert.equal((await urgencyLine.innerText()).trim(), "Due soon", `${theme}: the row states its urgency`);
            const ink = (await computedStyle(urgencyLine, ["color"]))["color"];
            assert.ok(sameComputedColor(ink!, info!), `${theme}: the profile's Due soon line takes the information ink`);
            assert.ok(!sameComputedColor(ink!, warning!), `${theme}: and not the warning ink Waiting keeps`);
          },
        );
      }
      // The general work-row rule keeps its warning ink for engagement and
      // project histories, and the client grid's own rule the information ink
      // the profile's urgency line was measured with above.
      assert.match(UI_STYLE, /\.row-content>\.urgency\.soon\{color:var\(--warning-text\)\}/,
        "the general work-row rule keeps its warning ink");
      assert.match(UI_STYLE, /\.client-grid \.urgency\.soon\{color:var\(--info-text\)\}/,
        "the client grid's own rule takes the information ink");
    } finally {
      restore();
      await server.close();
    }
  });
});

describe("hierarchy: meeting histories", () => {
  it("lists each scoped history once, newest first and ties by descending id", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const base = { clientId: s.client.id, engagementId: s.e1.id };
      const projectless = await server.store.createMeeting({ ...base, title: "Projectless", date: "2026-01-10" });
      const inProject = await server.store.createMeeting({ ...base, projectId: s.project.id, title: "In project", date: "2026-03-01" });
      const tieA = await server.store.createMeeting({ ...base, title: "Tie A", date: "2026-02-01" });
      const tieB = await server.store.createMeeting({ ...base, title: "Tie B", date: "2026-02-01" });
      const otherEngagement = await server.store.createMeeting({
        clientId: s.client.id,
        engagementId: s.e2.id,
        title: "Second engagement",
        date: "2026-04-01",
      });
      const foreign = await server.store.createMeeting({
        clientId: s.other.id,
        engagementId: (await server.store.snapshot()).engagements.find((e) => e.clientId === s.other.id)!.id,
        title: "Foreign",
        date: "2026-06-01",
      });

      const order = [otherEngagement, inProject, tieA.id < tieB.id ? tieB : tieA, tieA.id < tieB.id ? tieA : tieB, projectless];
      const ids = (fragment: string) =>
        [...fragment.matchAll(/href="\/meetings\/([^"/]+)"/g)].map((m) => m[1]);

      const client = await send(server.origin, `/clients/${s.client.id}`);
      const clientHistory = sectionOf(client.body, "Meetings");
      assert.deepEqual(ids(clientHistory), order.map((m) => m.id));
      for (const meeting of order) {
        assert.equal(clientHistory.split(`href="/meetings/${meeting.id}"`).length - 1, 1, meeting.title);
        assert.equal(clientHistory.split(`href="/meetings/${meeting.id}/edit"`).length - 1, 1, meeting.title);
      }
      assert.ok(!client.body.includes("Foreign"));

      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const engagementRecord = readRecord(engagement.body);
      const meetings = engagementRecord.section("Meetings");
      const expected = order.filter((m) => m.id !== otherEngagement.id);
      assert.deepEqual(meetings.rows.map((row) => row.id), expected.map((m) => m.id));
      assert.deepEqual(
        meetings.rows.map((row) => [row.title, row.detailHref, row.editHref]),
        expected.map((m) => [m.title, `/meetings/${m.id}`, `/meetings/${m.id}/edit`]),
      );
      assert.deepEqual(
        meetings.rows.map((row) => row.datetime),
        expected.map((m) => m.date),
        "each dated row carries its stored calendar day",
      );
      assert.equal(
        engagementRecord.headerActions(meetings.element).find((action) => action.label === "Import transcript")?.href,
        `/engagements/${s.e1.id}/transcripts/import`,
      );

      const project = await send(server.origin, `/projects/${s.project.id}`);
      assert.deepEqual(ids(sectionOf(project.body, "Meetings")), [inProject.id]);
      assert.ok(!project.body.includes("Second engagement"));
      assert.ok(!project.body.includes("Foreign"));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: archive inheritance", () => {
  it("inherits notices and hides archived work from rows and totals", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("project", s.project.id, true);

      // The project's task is hidden through its parent, in rows and in totals.
      const client = await send(server.origin, `/clients/${s.client.id}`);
      assert.ok(!client.body.includes(`href="/tasks/${s.projectTask.id}"`));
      assert.ok(client.body.includes(`href="/tasks/${s.onlyTask.id}"`));
      const project = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(project.status, 200);
      assert.match(mainBody(project.body), /This record is archived/);
      assert.ok(project.body.includes("Restore"), "the directly archived project offers its one Restore");

      // Restoring reveals the work again.
      await server.store.setArchived("project", s.project.id, false);
      const restored = await send(server.origin, `/clients/${s.client.id}`);
      assert.ok(restored.body.includes(`href="/tasks/${s.projectTask.id}"`));

      // An archived client has no usable chooser: the page offers no
      // child-creation action and its Record management section names the
      // Restore control once, beside one restore-before-adding instruction.
      await server.store.setArchived("client", s.client.id, true);
      const hidden = await send(server.origin, `/clients/${s.client.id}`);
      assert.equal(hidden.status, 200);
      const header = clientHeaderOf(mainBody(hidden.body));
      assert.ok(header.includes(statusBadge("archived")), "the header carries the Archived badge");
      assert.match(header, new RegExp(`${escapeHtml("0 visible engagements")}`));
      // One Restore control, on the client's own record, in Record management.
      assert.equal((hidden.body.match(/>Restore<\/button>/g) ?? []).length, 1);
      const management = sectionOf(hidden.body, "Record management");
      assert.match(management, /action="\/clients\/[^"]+\/unarchive"/);
      assert.match(management, /This record is archived/);
      assert.equal(
        (management.match(/Use the Restore control in Record management before adding to this archived client\./g) ?? []).length,
        1,
        "the one restore-before-adding instruction",
      );
      // No child-creation action survives on the whole page. The client's
      // engagements are all hidden, so the Engagements section renders its
      // plain empty sentence and no engagement row at all: the row renderer,
      // which always renders the engagement's own Add project, is therefore
      // never reached with an archived client.
      const hiddenMain = mainBody(hidden.body);
      assert.ok(!hiddenMain.includes("engagement-content"), "an archived client renders no engagement rows");
      for (const creation of [
        `/clients/${s.client.id}/engagements/new`,
        `/engagements/${s.e1.id}/projects/new`,
        `/new/task?client=${s.client.id}`,
        `/new/work-item?client=${s.client.id}`,
        `/new/meeting?client=${s.client.id}`,
      ]) {
        assert.ok(!hiddenMain.includes(creation), creation);
      }
      // Edit and the archived board still open.
      assert.match(hiddenMain, new RegExp(`href="/clients/${s.client.id}/edit"`));
      assert.match(hiddenMain, new RegExp(`href="/clients/${s.client.id}/kanban"`));
      assert.equal((await send(server.origin, `/clients/${s.client.id}/edit`)).status, 200);
      assert.equal((await send(server.origin, `/clients/${s.client.id}/kanban`)).status, 200);

      // The Restore form posts to the client's own unarchive endpoint.
      assert.equal((management.match(/action="\/clients\/[^"]+\/unarchive"/g) ?? []).length, 1);
      // Restoring the client brings every scoped chooser back.
      await server.store.setArchived("client", s.client.id, false);
      const visible = await send(server.origin, `/clients/${s.client.id}`);
      assert.equal(
        anchorLabelled(sectionOf(visible.body, "Engagements"), "Add engagement").href,
        `/clients/${s.client.id}/engagements/new`,
      );
      assert.equal(
        sectionOf(visible.body, "Engagements").split("/projects/new").length - 1,
        2,
        "both visible engagements offer their own project destination",
      );
      assert.equal(
        anchorLabelled(sectionIn(clientWorkFragment(mainBody(visible.body)), "Current tasks"), "Add task").href,
        `/new/task?client=${s.client.id}`,
      );
      assert.equal(
        anchorLabelled(sectionOf(visible.body, "Meetings"), "Add meeting").href,
        `/new/meeting?client=${s.client.id}`,
      );
      assert.ok(!visible.body.includes("Use the Restore control in Record management before adding"));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: the client detail page read by its own panels", () => {
  it("returns two same-name engagements by their distinct stored ids", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Twice" });
      const first = await server.store.createEngagement({ clientId: client.id, name: "Identical", status: "active" });
      const second = await server.store.createEngagement({ clientId: client.id, name: "Identical", status: "planned" });
      const firstProject = await server.store.createProject({ engagementId: first.id, name: "First project" });
      const secondProject = await server.store.createProject({ engagementId: second.id, name: "Second project" });
      await server.store.createTask({ clientId: client.id, engagementId: first.id, title: "Waiting task", status: "waiting" });
      await server.store.createTask({ clientId: client.id, engagementId: second.id, title: "Open one", status: "open" });
      await server.store.createTask({ clientId: client.id, engagementId: second.id, title: "Open two", status: "open" });

      const reply = await send(server.origin, `/clients/${client.id}`);
      assert.equal(reply.status, 200);
      const page = new ClientPage(reply.body);

      // The header carries the name, the status and the visible-engagement count.
      assert.equal(page.header?.name, "Twice");
      assert.equal(page.header?.type, "Client profile");
      assert.equal(page.header?.status, "Active");
      assert.equal(page.header?.engagementCount, 2);
      assert.equal(page.header?.edit?.href, `/clients/${client.id}/edit`);

      // Both rows share a name and are told apart only by their stored ids.
      assert.deepEqual(page.engagements.map((row) => row.id), [first.id, second.id]);
      for (const row of page.engagements) assert.equal(row.name, "Identical");

      const firstRow = page.engagement(first.id);
      const secondRow = page.engagement(second.id);
      assert.ok(firstRow !== undefined && secondRow !== undefined);
      assert.equal(firstRow.status, "Active");
      assert.equal(secondRow.status, "Planned");
      assert.deepEqual(firstRow.projects.map((project) => project.name), ["First project"]);
      assert.equal(firstRow.project(firstProject.id)?.href, `/projects/${firstProject.id}`);
      assert.equal(firstRow.project(secondProject.id), undefined);
      assert.deepEqual(secondRow.projects.map((project) => project.name), ["Second project"]);

      // The tally is the engagement's own, in workflow order, zero counts shown.
      assert.deepEqual(firstRow.tally, [
        { count: 0, wording: "Open" },
        { count: 0, wording: "In progress" },
        { count: 1, wording: "Waiting" },
        { count: 0, wording: "Done" },
      ]);
      assert.deepEqual(secondRow.tally.map((row) => row.count), [2, 0, 0, 0]);

      // Each row's Add project is its own scoped destination.
      assert.equal(firstRow.addProject?.label, "Add project");
      assert.equal(firstRow.addProject?.href, `/engagements/${first.id}/projects/new`);
      assert.equal(secondRow.addProject?.href, `/engagements/${second.id}/projects/new`);
    } finally {
      await server.close();
    }
  });

  it("reads an empty client's guidance and its creation links inside their own panels", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Fresh" });
      const page = new ClientPage((await send(server.origin, `/clients/${client.id}`)).body);

      assert.deepEqual(page.profile, []);
      assert.deepEqual(page.engagements, []);
      assert.equal(page.header?.engagementCount, 0);
      const engagements = page.section("engagements");
      assert.ok(engagements !== undefined);
      assert.equal(engagements.title, "Engagements");
      assert.equal(engagements.link("Add engagement")?.href, `/clients/${client.id}/engagements/new`);
      assert.deepEqual(engagements.guidance, ["Add an engagement before adding projects."]);

      // The Profile card always shows its rate row; with a blank text profile
      // no facts are printed and no empty-profile sentence is stated.
      assert.deepEqual(page.section("profile")?.guidance, []);
      assert.equal(page.profileRate?.label, "Hourly rate");
      assert.equal(page.profileRate?.value, "Not set");
      assert.equal(page.profileRate?.state, "unset");
      assert.deepEqual(page.section("current-tasks")?.guidance, ["No current tasks."]);
      assert.deepEqual(page.section("work-items")?.guidance, ["No open work items."]);
      assert.equal(page.section("meetings")?.link("Add meeting")?.href, `/new/meeting?client=${client.id}`);
      // The one Add work item sits in the Work items header beside its counted
      // Show closed switch, while the Decisions card states its own quiet
      // sentence without a creation action of its own.
      assert.equal(
        page.section("work-items")?.link("Add work item")?.href,
        `/new/work-item?client=${client.id}`,
      );
      const decisions = page.section("decisions");
      assert.ok(decisions !== undefined, "the Decisions card is drawn");
      assert.equal(decisions!.link("Add work item"), undefined, "Decisions offers no creation action");
      assert.deepEqual(decisions!.guidance, ["No decisions recorded yet."]);

      // The jump bar follows the header and lands on real fragments.
      assert.deepEqual(page.jump.map((link) => link.label), ["Profile", "Work", "Meetings", "Client board"]);
      for (const [label, fragment] of [["Profile", "profile"], ["Work", "work"], ["Meetings", "meetings"]] as const) {
        const link = page.jump.find((entry) => entry.label === label);
        assert.equal(link?.href, `#${fragment}`);
        assert.ok(page.page.byId(fragment) !== undefined, `#${fragment} resolves`);
      }
      assert.equal(page.jump.find((entry) => entry.label === "Client board")?.href, `/clients/${client.id}/kanban`);
    } finally {
      await server.close();
    }
  });

  it("reads a task's title, owner, date and edit link from its own row", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Sam's" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery", status: "active" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft",
        owner: "Sam",
        dueDate: "2026-12-02",
        status: "open",
      });
      const page = new ClientPage((await send(server.origin, `/clients/${client.id}`)).body);

      const current = page.section("current-tasks");
      assert.ok(current !== undefined);
      const row = current.row(task.id);
      assert.ok(row !== undefined, "the row is found by its stored id inside Current tasks");
      assert.equal(row.title, "Draft");
      assert.equal(row.owner, "Sam");
      assert.equal(row.priority, "Normal");
      assert.equal(row.date, "Wed 2 Dec 2026");
      assert.equal(row.datetime, "2026-12-02");
      assert.equal(row.editHref, `/tasks/${task.id}/edit`);
      assert.equal(row.edit?.label, "Edit Draft");
      assert.equal(current.row("task-missing"), undefined);
    } finally {
      await server.close();
    }
  });

  it("reads a hostile title once, escaped, and its named Edit control", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Escaping & Co" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery", status: "active" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Task <review> & plan",
        status: "open",
      });
      const item = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Decision <now> & then",
        kind: "decision",
        state: "open",
      });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff <1> & 2",
        date: "2028-02-01",
      });
      const reply = await send(server.origin, `/clients/${client.id}`);
      const page = new ClientPage(reply.body);

      assert.equal(page.section("current-tasks")?.row(task.id)?.title, "Task <review> & plan");
      assert.equal(page.section("decisions")?.row(item.id)?.title, "Decision <now> & then");
      assert.equal(page.section("meetings")?.row(meeting.id)?.title, "Kickoff <1> & 2");
      assert.equal(page.section("current-tasks")?.row(task.id)?.edit?.label, "Edit Task <review> & plan");
      // The raw markup still escapes each metacharacter once, in the element
      // whose own text is under test.
      const rawRow = page.page.within(page.section("current-tasks")?.element, "data-record-id")[0];
      assert.ok(rawRow !== undefined);
      assert.ok(rawRow.outer.includes("Task &lt;review&gt; &amp; plan"));
      assert.ok(!rawRow.outer.includes("Task <review> & plan"));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: an archived client read through its own panels", () => {
  it("keeps its Restore form, hides every row and offers no creation link", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("client", s.client.id, true);
      const page = new ClientPage((await send(server.origin, `/clients/${s.client.id}`)).body);

      assert.equal(page.header?.status, "Archived");
      assert.equal(page.header?.engagementCount, 0);
      assert.deepEqual(page.engagements, [], "a hidden client renders no engagement row");
      const management = page.management;
      assert.ok(management !== undefined);
      assert.equal(management.title, "Record management");
      // The Restore form posts to the client's own unarchive endpoint.
      assert.deepEqual(
        management.forms.map((form) => [form.method, form.action]),
        [["post", `/clients/${s.client.id}/unarchive`]],
      );
      assert.deepEqual(management.forms[0].labels, ["Restore"]);
      // No child-creation action survives anywhere on the page.
      for (const section of page.sections) {
        for (const label of ["Add engagement", "Add project", "Add task", "Add work item", "Add meeting"]) {
          assert.equal(section.link(label), undefined, `${section.key} offers no ${label}`);
        }
      }
      assert.deepEqual(page.section("engagements")?.guidance, ["No engagements yet."]);
      assert.equal(page.guidance.filter((text) => text.startsWith("Use the Restore control")).length, 1);
    } finally {
      await server.close();
    }
  });
});

describe("record reader: engagement and project details", () => {
  it("reads an engagement's facts, scoped tallies and child rows from the panels that own them", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const item = await server.store.createItem({
        clientId: s.client.id,
        engagementId: s.e1.id,
        kind: "blocker",
        title: "Blocked on access",
        state: "open",
      });
      const page = await send(server.origin, `/engagements/${s.e1.id}`);
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Discovery");
      assert.deepEqual(record.edit(), { label: "Edit engagement", href: `/engagements/${s.e1.id}/edit` });
      assert.equal(record.fact("Status").text, "Active");
      assert.equal(record.fact("Projects").text, "1 visible project", "a singular tally reads once");
      assert.deepEqual(
        record.ancestry().map((entry) => entry.label),
        ["Acme", "Discovery"],
        "the engagement links its own client and itself as the current place",
      );
      // The project list is its own panel, read by its own rows.
      const projects = record.section("Projects");
      assert.deepEqual(
        projects.rows.map((row) => [row.id, row.title, row.detailHref]),
        [[s.project.id, "Prototype", `/projects/${s.project.id}`]],
        "the project row names its own record and destination",
      );
      // Details keeps its objectives alone; the engagement's tally leads Work.
      assert.deepEqual(record.tally(record.section("Details").element).pairs, [], "Details carries no tally");
      assert.equal(
        record.parts(record.section("Details").element).find((part) => part.kind === "text")?.title,
        "",
      );
      assert.match(record.section("Details").text, /No objectives recorded yet\./);
      // Beside Objectives the Details panel carries the inline terms form: one
      // marked form posting to the engagement's edit handler, the optional rate
      // and rounding rule controls, the rate explanation naming the owning
      // Profile and the one Save changes action.
      const detailsElement = record.section("Details").element;
      const detailsPage = new Page(page.body);
      const termsElement = detailsPage
        .within(detailsElement, "data-engagement-terms")
        .find((element) => element.tag === "form");
      assert.ok(termsElement !== undefined, "Details carries its own terms form");
      const terms = new FormPage(detailsPage, termsElement);
      assert.equal(terms.action, `/engagements/${s.e1.id}/edit`, "the terms form posts to the engagement edit handler");
      assert.equal(terms.value("id"), s.e1.id, "the hidden identity travels in the terms form");
      assert.equal(terms.value("hourlyRate"), "", "an engagement with no own rate opens empty");
      assert.equal(terms.value("roundingRule"), "quarter_hour", "the stored default rule shows selected");
      assert.equal(terms.control("hourlyRate")?.optional, true, "the rate is marked optional");
      assert.equal(terms.control("hourlyRate")?.label, "Hourly rate ($) (optional)");
      assert.equal(terms.submitLabel, "Save changes", "the inline form saves through one labelled control");
      const detailsHelp = detailsPage.within(detailsElement, "data-engagement-rate-help")[0];
      assert.ok(detailsHelp !== undefined, "the terms form explains which price applies");
      assert.ok(
        visibleText(detailsHelp).includes("Leave blank to leave the engagement unpriced."),
        "an unpriced client and engagement explain the unpriced outcome",
      );
      const detailsProfile = detailsPage.links(detailsHelp).find((anchor) => visibleText(anchor) === "Profile");
      assert.equal(detailsProfile?.href, `/clients/${s.client.id}#profile`, "the explanation links the owning Profile");
      // The engagement-only work is in its own nested group; the project's task is not.
      const work = record.section("Work");
      const workTally = record.tally(work.element);
      assert.deepEqual(workTally.pairs.map((pair) => [pair.count, pair.label]), [
        [2, "Open"],
        [0, "In progress"],
        [0, "Waiting"],
        [0, "Done"],
      ], "the engagement's tally counts both the unassigned and project work");
      assert.equal(workTally.openItems, "1 open work item");
      // The tally leads the panel, ahead of the projectless histories and the
      // project groups in their existing order.
      assert.deepEqual(
        record.parts(work.element).map((part) => part.kind),
        ["head", "header-actions", "tally", "open-items", "group", "group", "group"],
        "Work opens on its tally and its header controls",
      );
      assert.deepEqual(
        record.parts(work.element).filter((part) => part.kind === "group").map((part) => part.scope),
        ["", "", s.project.id],
        "the project group is the only project-scoped group and it comes last",
      );
      const tasks = record.group(work.element, "Tasks without a project");
      assert.deepEqual(
        tasks.rows.map((row) => [row.title, row.detailHref, row.editHref]),
        [["Engagement-only task", `/tasks/${s.onlyTask.id}`, `/tasks/${s.onlyTask.id}/edit`]],
        "the unassigned list holds exactly the engagement-only task",
      );
      const items = record.group(work.element, "Work items without a project");
      assert.equal(items.rows[0].title, "Blocked on access", "the item's row keeps its own title");
      assert.equal(items.rows[0].datetime, "", "a work-item row carries no date");
      // The project scope's own group holds only the project's work: its totals
      // sit immediately beneath its named head, and its histories follow.
      const scope = record.projectGroup(work.element, s.project.id);
      assert.deepEqual(scope.rows.map((row) => row.title), ["P task"]);
      assert.equal(scope.title, `Project ${s.project.name}`, "the group heading names the project");
      const projectTally = record.tally(scope.element);
      assert.deepEqual(projectTally.pairs.map((pair) => [pair.count, pair.label]), [
        [1, "Open"],
        [0, "In progress"],
        [0, "Waiting"],
        [0, "Done"],
      ], "the project's own tally counts only its own work");
      assert.equal(projectTally.openItems, "0 open work items", "and its own open work-item phrase");
      assert.deepEqual(
        record.parts(scope.element).map((part) => part.kind),
        ["head", "header-actions", "tally", "open-items", "group"],
        "the project group states its totals after its head and before its histories",
      );
      assert.deepEqual(
        record.parts(scope.element).filter((part) => part.kind === "group").map((part) => part.title),
        ["Tasks"],
        "its totals lead and its populated history follows",
      );
      assert.deepEqual(record.quantities(scope.element), [1], "the Tasks history shows its own quantity");
      assert.deepEqual(record.historyTitles(scope.element), ["Tasks"], "the history title stays apart from its quantity");
      // The engagement tally never picks up the project's own figures.
      assert.equal(record.tally(work.element).pairs[0].count, 2);
      // Record management is the last panel and offers the archive control.
      assert.equal(record.sectionTitles().at(-1), "Record management");
      assert.equal(record.management().archive?.action, `/engagements/${s.e1.id}/archive`);
      assert.equal(record.management().noticePresent, false);
    } finally {
      await server.close();
    }
  });

  it("reads a project's work, meetings and inherited archive guidance, excluding its sibling", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const sibling = await server.store.createProject({ engagementId: s.e2.id, name: "Prototype" });
      await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e2.id,
        projectId: sibling.id,
        title: "Other project task",
        status: "open",
      });
      const page = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Prototype");
      assert.deepEqual(record.edit(), { label: "Edit project", href: `/projects/${s.project.id}/edit` });
      assert.equal(record.fact("Status").text, "Planned");
      // Only this project's own work appears, and its sibling's does not.
      assert.deepEqual(
        record.rows().map((row) => row.title),
        ["P task"],
        "the sibling project's task never appears",
      );
      const ownTally = record.tally(record.section("Details").element);
      assert.deepEqual(ownTally.pairs.map((pair) => [pair.count, pair.label]), [
        [1, "Open"],
        [0, "In progress"],
        [0, "Waiting"],
        [0, "Done"],
      ], "the project's own tally counts only its own work");
      assert.equal(ownTally.openItems, "0 open work items");
      // The inherited archive names its engagement ancestor and offers no form.
      await server.store.setArchived("engagement", s.e1.id, true);
      const archived = readRecord((await send(server.origin, `/projects/${s.project.id}`)).body);
      const management = archived.management();
      assert.equal(management.noticePresent, true, "the project shows the inherited notice");
      assert.deepEqual(management.ancestors, [{ label: "Discovery", href: `/engagements/${s.e1.id}` }]);
      assert.equal(management.restore, undefined, "an inherited archive offers no restore");
      // The project is hidden through its engagement, not by its own flag, so
      // it keeps its own archive control and never borrows a restore.
      assert.equal(management.archive?.action, `/projects/${s.project.id}/archive`);
      assert.equal(management.disclosure?.summary, "Archive…");
      assert.deepEqual(
        record.ancestry().map((entry) => entry.label),
        ["Acme", "Discovery", "Prototype"],
        "the project links its own ancestry",
      );
    } finally {
      await server.close();
    }
  });
});

describe("record reader: the client profile's five detail pages carry their own history", () => {
  it("D2: links Draft from Pricing's Tasks and Kickoff with both destinations from one engagement meeting row", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Pricing",
        status: "active",
      });
      const draft = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Draft",
        status: "waiting",
        priority: "high",
        owner: "Sam",
        dueDate: "2026-12-02",
      });
      assert.equal(project.id, "project-1", "the first project is project-1");
      assert.equal(draft.id, "task-1", "the first task is task-1");
      const kickoff = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff",
        date: "2026-11-05",
        notes: "Agreed Friday",
      });
      assert.equal(kickoff.id, "meeting-1", "the first meeting is meeting-1");

      // Pricing's Tasks group holds Draft, with its owner, priority, status,
      // due date and urgency, and its own named pencil edit.
      const projectPage = await send(server.origin, `/projects/${project.id}`);
      assert.equal(projectPage.status, 200);
      const projectRecord = readRecord(projectPage.body);
      assert.equal(projectRecord.title(), "Pricing");
      const work = projectRecord.section("Work");
      assert.ok(work !== undefined, "the project page shows its Work card");
      const tasks = projectRecord.group(work.element, "Tasks");
      assert.deepEqual(
        tasks.rows.map((row) => [row.id, row.title, row.detailHref, row.editHref]),
        [["task-1", "Draft", `/tasks/${draft.id}`, `/tasks/${draft.id}/edit`]],
        "Pricing's Tasks group links Draft to its own record and edit form",
      );
      assert.equal(tasks.rows[0].datetime, "2026-12-02", "the row carries the task's due date");
      assert.match(tasks.rows[0].text, /Sam/, "the row names the task's owner");
      assert.match(tasks.rows[0].text, /High/, "the row states the priority");
      assert.match(tasks.rows[0].text, /Waiting/, "the row states the workflow status");
      assert.match(tasks.rows[0].text, /Overdue/, "the row states the urgency from the page's day");

      // The engagement's meeting history links Kickoff and its edit form from
      // the same row, even though Kickoff belongs to no project.
      const engagementPage = await send(server.origin, `/engagements/${engagement.id}`);
      assert.equal(engagementPage.status, 200);
      const engagementRecord = readRecord(engagementPage.body);
      const meetings = engagementRecord.section("Meetings");
      assert.ok(meetings !== undefined, "the engagement page shows its Meetings card");
      assert.deepEqual(
        meetings.rows.map((row) => [row.id, row.title, row.detailHref, row.editHref]),
        [["meeting-1", "Kickoff", `/meetings/${kickoff.id}`, `/meetings/${kickoff.id}/edit`]],
        "one engagement meeting row carries Kickoff and its edit form",
      );
      assert.equal(meetings.rows[0].datetime, "2026-11-05", "the row carries the meeting's date");
      // The inclusive history keeps an engagement-only meeting, and the scoped
      // project history below it stays empty rather than borrowing it.
      const meetingsSection = engagementRecord.sectionTitles();
      assert.deepEqual(meetingsSection, ["Details", "Projects", "Work", "Meetings", "Record management"]);
    } finally {
      await server.close();
    }
  });
});

describe("record reader: the populated engagement and project example", () => {
  /**
   * The issue's own example: one active engagement holding one project with a
   * short objective, eight open project tasks, one open project work item and
   * one dated project meeting. It runs in its own store so the shared seed's
   * projectless work and sibling coverage stay as they are.
   */
  async function populated(store: Store) {
    const client = await store.createClient({ name: "Northwind" });
    const engagement = await store.createEngagement({
      clientId: client.id,
      name: "Retainer",
      status: "active",
    });
    const project = await store.createProject({
      engagementId: engagement.id,
      name: "Prototype",
      objectives: "Prepare launch",
    });
    const tasks = [];
    for (let index = 1; index <= 8; index += 1) {
      tasks.push(
        await store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          projectId: project.id,
          title: `Draft ${index}`,
          status: "open",
        }),
      );
    }
    const item = await store.createItem({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      kind: "blocker",
      title: "Access",
      state: "open",
    });
    const meeting = await store.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Kickoff",
      date: "2026-03-01",
    });
    return { client, engagement, project, tasks, item, meeting };
  }

  it("reads the project group's heading, actions, rows and totals inside Work", async () => {
    const server = await running();
    try {
      const s = await populated(server.store);
      assert.equal(s.engagement.id, "engagement-1", "the first engagement is engagement-1");
      assert.equal(s.project.id, "project-1", "the first project is project-1");
      const page = await send(server.origin, `/engagements/${s.engagement.id}`);
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      const work = record.section("Work");
      // The engagement keeps its own primary and secondary Add actions in the
      // Work header, and the project keeps its own three beside its heading.
      assert.deepEqual(record.headerActions(work.element), [
        { label: "Add task", href: `/engagements/${s.engagement.id}/tasks/new` },
        { label: "Add work item", href: `/engagements/${s.engagement.id}/items/new` },
      ]);
      const group = record.projectGroup(work.element, s.project.id);
      assert.ok(group.text.startsWith("Project Prototype"), "the group heading names the project");
      assert.deepEqual(record.groupHeaderActions(group.element), [
        { label: "Open project", href: `/projects/${s.project.id}` },
        { label: "Add task", href: `/projects/${s.project.id}/tasks/new` },
        { label: "Add work item", href: `/projects/${s.project.id}/items/new` },
      ]);
      // The project's work rows in stored order: the eight Draft tasks and the
      // one open work item, each with its own detail and Edit destination.
      const rows = record.rowTuples(group.element);
      assert.deepEqual(
        rows.map((row) => row[0]),
        ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5", "Draft 6", "Draft 7", "Draft 8", "Access"],
        "the group shows its tasks then its work item",
      );
      assert.deepEqual(
        rows.map((row) => [row[1], row[2]]),
        [
          ...s.tasks.map((task) => [`/tasks/${task.id}`, `/tasks/${task.id}/edit`] as const),
          [`/items/${s.item.id}`, `/items/${s.item.id}/edit`] as const,
        ],
        "each row leads to its own record and its own Edit form",
      );
      // The Project totals are the project's own: eight open tasks, nothing in
      // the other statuses, and its one open work item.
      const tally = record.tally(group.element);
      assert.deepEqual(
        tally.pairs.map((pair) => [pair.count, pair.label]),
        [[8, "Open"], [0, "In progress"], [0, "Waiting"], [0, "Done"]],
        "the project totals count only this project's work",
      );
      assert.equal(tally.openItems, "1 open work item");
      const groupList = record.page.within(group.element, "data-count-scope")[0];
      assert.ok(groupList !== undefined, "the project group serves its own totals list");
      // The group's heading, its own controls, its rows and its totals are read
      // as a reader meets them: the heading names the project, its totals follow
      // immediately and its histories come last, and each control and row keeps
      // its own words and destination at both widths.
      const tree = record.page;
      const heading = tree.descendants(group.element).find((child) => /^h[1-6]$/.test(child.tag));
      assert.ok(heading !== undefined, "the group draws its own heading");
      assert.equal(visibleText(heading), `Project ${s.project.name}`, "the heading names the project");
      // The project's own totals lead its two histories, in that order.
      assert.deepEqual(
        record
          .parts(group.element)
          .filter((part) => part.kind === "group" || part.kind === "tally")
          .map((part) => part.title),
        ["Project totals", "Tasks", "Work items"],
      );
      assert.deepEqual(record.quantities(group.element), [8, 1], "each history shows its own quantity");
      for (const width of [1366, 390] as const) {
        const options = { width, theme: "light" } as const;
        // The three controls keep their words, order and destinations, and the
        // two creation controls keep their leading plus while Open project
        // carries no creation glyph.
        assert.deepEqual(record.groupHeaderActions(group.element), [
          { label: "Open project", href: `/projects/${s.project.id}` },
          { label: "Add task", href: `/projects/${s.project.id}/tasks/new` },
          { label: "Add work item", href: `/projects/${s.project.id}/items/new` },
        ], `${width}: the group keeps its own controls in order`);
        assert.equal(graphicsAround(record.groupActionElement(group.element, "Open project")!).before, 1, `${width}: Open project draws its open-folder glyph`);
        assert.equal(graphicsAround(record.groupActionElement(group.element, "Add task")!).before, 1, `${width}: Add task keeps its plus`);
        assert.equal(graphicsAround(record.groupActionElement(group.element, "Add work item")!).before, 1, `${width}: Add work item keeps its plus`);
        // Every row keeps its own linked title, its own Edit control and its own
        // date; each Work row begins and ends at the same inline edge as the
        // group's heading, its histories' headings and its Project totals, so the
        // rows keep one gutter from both card edges rather than a narrower one
        // of their own. The edges are measured in Chromium on the rendered
        // elements, so restoring the row's narrow client-grid gutter fails here
        // without naming a spacing value.
        const measured: { rowTitles: string[]; rowDetails: string[]; rowEdits: string[] } =
          await browserFixture.withPage(
          { origin: server.origin, path: `/engagements/${s.engagement.id}` },
          { width, theme: "light" },
          async (view) => {
            const workPanel = recordPanel(view, "Work");
            const scopeGroup = view.locator(`[data-project-scope="${s.project.id}"]`).first();
            assert.equal(await scopeGroup.count(), 1, `${width}: the project group is drawn once`);
            const groupHeading = scopeGroup.locator("[data-group-head] > h3").first();
            const headingText = await groupHeading.evaluate((element) => element.textContent ?? "");
            assert.equal(headingText.replace(/\s+/g, " ").trim(), `Project ${s.project.name}`,
              `${width}: the group heading names the project`);
            const historyHeadings = scopeGroup.locator('[data-work-family] > [data-group-toolbar] > h4');
            const totalsHeading = scopeGroup.locator("[data-tally-block] > h4").first();
            assert.deepEqual(
              (await historyHeadings.allInnerTexts()).map((text) => text.trim().replace(/\s*\d+\s*$/, "")),
              ["Tasks", "Work items"],
              `${width}: the group states its two histories after its totals`,
            );
            assert.equal((await totalsHeading.innerText()).trim(), "Project totals", `${width}: Project totals names its block`);
            const firstTallyCell = scopeGroup.locator("ul[data-count-scope] > li").first();
            const firstRow = scopeGroup.locator("[data-row-content]").first();
            const reference = await accumulatedInlineEdges(groupHeading, workPanel, `${width} project heading`);
            assert.ok(reference.start > 0 && reference.end > 0, `${width}: the heading keeps a gutter from both edges`);
            assert.ok(Math.abs(reference.end - reference.start) <= LAYOUT_EPSILON,
              `${width}: the heading's gutter is symmetric (${reference.start} vs ${reference.end})`);
            const edges: (readonly [string, Locator])[] = [
              ["the project heading", groupHeading],
              ["the Project totals heading", totalsHeading],
              ["the Tasks heading", historyHeadings.nth(0)],
              ["the Work items heading", historyHeadings.nth(1)],
              ["the first Project totals cell", firstTallyCell],
              ["the first Work row", firstRow],
            ];
            for (const [name, element] of edges) {
              assert.equal(await element.count(), 1, `${width}: ${name} is drawn once`);
              assertEdgesEqual(
                await accumulatedInlineEdges(element, workPanel, `${width} ${name}`),
                reference,
                `${width}: ${name} begins and ends at the Work content edge`,
              );
            }
            const rowTitles: string[] = [];
            const rowDetails: string[] = [];
            const rowEdits: string[] = [];
            for (const id of [...s.tasks.map((task) => task.id), s.item.id]) {
              const title = rowTitle(view, id);
              rowTitles.push((await title.innerText()).trim());
              rowDetails.push((await title.getAttribute("href")) ?? "");
              rowEdits.push((await rowEdit(view, id).getAttribute("href")) ?? "");
            }
            return { rowTitles, rowDetails, rowEdits };
          },
        );
        assert.deepEqual(measured.rowTitles, [
          "Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5", "Draft 6", "Draft 7", "Draft 8", "Access",
        ], `${width}: the group shows its tasks then its work item`);
        assert.deepEqual(measured.rowDetails, [
          ...s.tasks.map((task) => `/tasks/${task.id}`),
          `/items/${s.item.id}`,
        ], `${width}: each row keeps its own destination`);
        assert.deepEqual(measured.rowEdits, [
          ...s.tasks.map((task) => `/tasks/${task.id}/edit`),
          `/items/${s.item.id}/edit`,
        ], `${width}: each row keeps its own Edit form`);
        for (const row of record.rowTuples(group.element)) {
          assert.ok(row[0] !== "", `${width}: the row keeps its own words`);
          assert.match(row[1], /^\/(tasks|items)\//, `${width}: ${row[0]} keeps its own destination`);
          assert.match(row[2], /\/edit$/, `${width}: ${row[0]} keeps its own named Edit control`);
        }
      }
      // Its totals lead and its histories follow.
      assert.deepEqual(
        record
          .parts(group.element)
          .filter((part) => part.kind === "group" || part.kind === "tally")
          .map((part) => part.title),
        ["Project totals", "Tasks", "Work items"],
      );
      assert.deepEqual(record.sectionTitles(), [
        "Details",
        "Projects",
        "Work",
        "Meetings",
        "Record management",
      ]);
    } finally {
      await server.close();
    }
  });

  /**
   * The issue's compact phone example: one active engagement holding four
   * projects in the order they were created. Website Refresh has one done task
   * and the next three hold no eligible work at all, so the phone page states
   * each empty group once while the desktop page keeps their zero totals.
   */
  async function renovation(store: Store) {
    const client = await store.createClient({ name: "Northwind" });
    const engagement = await store.createEngagement({ clientId: client.id, name: "Renovation" });
    const refresh = await store.createProject({ engagementId: engagement.id, name: "Website Refresh" });
    const study = await store.createProject({ engagementId: engagement.id, name: "Pricing Study" });
    const guide = await store.createProject({ engagementId: engagement.id, name: "Onboarding Guide" });
    const plan = await store.createProject({ engagementId: engagement.id, name: "Hiring Plan" });
    const finished = await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: refresh.id,
      title: "Retire the old page",
      status: "done",
    });
    const meeting = await store.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: plan.id,
      title: "Weekly review",
      date: "2026-03-01",
    });
    return { client, engagement, refresh, study, guide, plan, finished, meeting };
  }

  it("D2: compacts the empty project groups on phones and keeps their desktop totals", async () => {
    const server = await running();
    try {
      const s = await renovation(server.store);
      assert.equal(s.engagement.id, "engagement-1", "the first engagement is engagement-1");
      const path = `/engagements/${s.engagement.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      const work = record.section("Work");
      // The projects keep their stored order, and only the three empty groups
      // are marked; every group still emits its totals for the desktop page.
      assert.deepEqual(
        record.projectGroups(work.element).map((group) => group.title),
        ["Project Website Refresh", "Project Pricing Study", "Project Onboarding Guide", "Project Hiring Plan"],
        "the groups follow in stored order",
      );
      const marked = record.page
        .within(work.element, "data-project-scope")
        .filter((element) => element.attrs.some((entry) => entry.name === "data-project-empty"))
        .map((element) => attrOf(element, "data-project-scope"));
      assert.deepEqual(marked, [s.study.id, s.guide.id, s.plan.id], "only the three empty groups carry the empty marker");
      for (const id of [s.refresh.id, s.study.id, s.guide.id, s.plan.id]) {
        const group = record.projectGroup(work.element, id);
        assert.deepEqual(
          record.tally(group.element).pairs.map((pair) => pair.count),
          [id === s.refresh.id ? 0 : 0, 0, 0, id === s.refresh.id ? 1 : 0],
          `the desktop totals stay in the emitted group for ${id}`,
        );
      }
      // The finished-only group keeps its one done task in the done partition,
      // states its done count and offers its switched-off Show done control.
      const refreshGroup = record.projectGroup(work.element, s.refresh.id);
      assert.deepEqual(
        record.tally(refreshGroup.element).pairs.map((pair) => [pair.count, pair.label]),
        [[0, "Open"], [0, "In progress"], [0, "Waiting"], [1, "Done"]],
        "Website Refresh counts its one finished task",
      );
      const doneSwitch = readScopedHistorySwitch(
        record.page,
        record.group(refreshGroup.element, "Tasks").element,
        "done",
      );
      assert.equal(doneSwitch.label, "Show done 1", "the finished task is counted behind Show done");
      assert.equal(doneSwitch.enabled, false, "Show done starts off");
      assert.equal(
        record.rows().some((row) => row.id === s.finished.id),
        false,
        "the finished row stays hidden while Show done is off",
      );
      // Each group keeps its project-qualified accessible controls and their own
      // destinations, and the three destinations all answer successfully.
      const expected = [
        [s.refresh.id, "Website Refresh"],
        [s.study.id, "Pricing Study"],
        [s.guide.id, "Onboarding Guide"],
        [s.plan.id, "Hiring Plan"],
      ] as const;
      for (const [id, name] of expected) {
        const group = record.projectGroup(work.element, id);
        assert.deepEqual(record.groupHeaderActions(group.element), [
          { label: "Open project", href: `/projects/${id}` },
          { label: "Add task", href: `/projects/${id}/tasks/new` },
          { label: "Add work item", href: `/projects/${id}/items/new` },
        ], `${name} keeps its three scoped controls`);
        assert.equal(attrOf(record.groupActionElement(group.element, "Open project"), "aria-label"), `Open project ${name}`);
        assert.equal(attrOf(record.groupActionElement(group.element, "Add task"), "aria-label"), `Add task to ${name}`);
        assert.equal(attrOf(record.groupActionElement(group.element, "Add work item"), "aria-label"), `Add work item to ${name}`);
      }
      for (const href of [`/projects/${s.study.id}`, `/projects/${s.study.id}/tasks/new`, `/projects/${s.study.id}/items/new`]) {
        assert.equal((await send(server.origin, href)).status, 200, `Pricing Study's ${href} answers`);
      }
      for (const theme of THEMES) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 390, theme }, async (view) => {
          const at = `390/${theme}`;
          const workPanel = recordPanel(view, "Work");
          const workBox = await renderedBox(workPanel, `${at} Work panel`);
          const overflow = await workPanel.evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
          }));
          assert.ok(overflow.scrollWidth <= overflow.clientWidth, `${at}: Work never scrolls sideways`);
          // Website Refresh keeps its done total and its switched-off Show done
          // control, with its finished row still hidden.
          const refresh = view.locator(`[data-project-scope="${s.refresh.id}"]`).first();
          assert.equal(await refresh.locator("ul[data-count-scope]").first().isVisible(), true,
            `${at}: Website Refresh still shows its Project totals on a phone`);
          assert.deepEqual(
            (await measureTallyList(refresh.locator("ul[data-count-scope]").first(), `${at} Website Refresh totals`))
              .map((cell) => [cell.label, cell.tone]),
            [["Open", "neutral"], ["In progress", "info"], ["Waiting", "warning"], ["Done", "success"]],
            `${at}: Website Refresh keeps its four written statuses`,
          );
          const showDone = refresh.getByRole("switch", { name: /Show done/ }).first();
          assert.equal(await showDone.isVisible(), true, `${at}: Website Refresh offers its Show done switch`);
          assert.equal(await showDone.getAttribute("aria-checked"), "false", `${at}: Show done starts off`);
          assert.equal(
            await view.locator(`[data-row-content][data-record-id="${s.finished.id}"]`).first().isVisible(),
            false,
            `${at}: the finished row stays hidden while Show done is off`,
          );
          // The three empty groups state their name and controls once and one
          // empty sentence instead of a visible totals block, and each stays
          // inside Work.
          for (const [id, name] of expected.slice(1)) {
            const group = view.locator(`[data-project-scope="${id}"]`).first();
            assert.equal(await group.getAttribute("data-project-empty"), "", `${at}: ${name} is marked empty`);
            const heading = group.locator("[data-group-head] > h3").first();
            assert.equal(await heading.isVisible(), true, `${at}: ${name} keeps its visible heading`);
            assert.equal(
              (await heading.evaluate((element) => element.textContent ?? "")).replace(/\s+/g, " ").trim(),
              `Project ${name}`,
              `${at}: ${name} keeps its Project label and name`,
            );
            for (const label of [`Open project ${name}`, `Add task to ${name}`, `Add work item to ${name}`]) {
              assert.equal(await group.getByRole("link", { name: label, exact: true }).first().isVisible(), true,
                `${at}: ${name} keeps its ${label} control`);
            }
            assert.equal(await group.getByRole("link", { name: `Open project ${name}`, exact: true }).first()
              .getAttribute("href"), `/projects/${id}`, `${at}: ${name} opens its own project`);
            const sentences = group.locator(":scope > p");
            assert.equal(await sentences.count(), 1, `${at}: ${name} states one empty sentence`);
            assert.equal(await sentences.first().isVisible(), true, `${at}: ${name} shows its empty sentence`);
            assert.equal((await sentences.first().innerText()).trim(), "No tasks or work items recorded yet.",
              `${at}: ${name} names its emptiness once`);
            // The Project totals heading, counts and open-item phrase are gone
            // from the visible content and from the accessible presentation.
            for (const hidden of [
              group.locator("[data-tally-block=project] > h4"),
              group.locator("[data-tally-block=project] [data-count-scope]"),
              group.locator("[data-tally-block=project] [data-tally]"),
            ]) {
              assert.equal(await hidden.first().isVisible(), false,
                `${at}: ${name} hides its Project totals from the visible page`);
            }
            assert.equal(await group.getByText("Project totals", { exact: true }).count() === 0 ||
              !(await group.getByText("Project totals", { exact: true }).first().isVisible()), true,
              `${at}: ${name} names no Project totals heading in the accessible page`);
            assert.equal(await group.getByRole("list").count() > 0, false,
              `${at}: ${name} draws no visible status list of zero totals`);
            const box = await renderedBox(group, `${at} ${name} group`);
            assert.ok(box.left >= workBox.left - LAYOUT_EPSILON && box.right <= workBox.right + LAYOUT_EPSILON,
              `${at}: ${name} stays inside Work`);
          }
          // The engagement-wide tally stays visible with its zeroes, and Meetings
          // follows Hiring Plan.
          const engagementCells = await measureTallyList(
            view.locator('[data-tally-block="engagement"] ul[data-count-scope]').first(),
            `${at} Task counts`,
          );
          assert.deepEqual(
            engagementCells.map((cell) => cell.label),
            ["Open", "In progress", "Waiting", "Done"],
            `${at}: the engagement still words all four Task counts`,
          );
          assert.equal(
            (await view.locator('[data-tally-block="engagement"] [data-tally="open-items"]').first().innerText()).trim(),
            "0 open work items",
            `${at}: the engagement states its open-item total`,
          );
          const meetings = recordPanel(view, "Meetings");
          const lastGroup = view.locator(`[data-project-scope="${s.plan.id}"]`).first();
          assert.equal(await precedes(lastGroup, meetings), true, `${at}: Meetings follows Hiring Plan`);
        });
      }
      // The same page at the desktop width keeps every empty group's zero totals
      // and its one empty sentence, beside its name and controls.
      for (const theme of THEMES) {
        await browserFixture.withPage({ origin: server.origin, path }, { width: 1366, theme }, async (view) => {
          const at = `1366/${theme}`;
          for (const [id, name] of expected.slice(1)) {
            const group = view.locator(`[data-project-scope="${id}"]`).first();
            const totals = group.locator("[data-tally-block=project]").first();
            assert.equal(await totals.isVisible(), true, `${at}: ${name} shows its desktop Project totals`);
            assert.equal(await group.getByText("Project totals", { exact: true }).first().isVisible(), true,
              `${at}: ${name} names its desktop totals heading`);
            const cells = await measureTallyList(group.locator("ul[data-count-scope]").first(), `${at} ${name} totals`);
            assert.deepEqual(cells.map((cell) => [cell.label, cell.tone]), [
              ["Open", "neutral"], ["In progress", "info"], ["Waiting", "warning"], ["Done", "success"],
            ], `${at}: ${name} words all four zero counts`);
            assert.equal(
              (await group.locator('[data-tally="open-items"]').first().innerText()).trim(),
              "0 open work items",
              `${at}: ${name} states its zero open-item phrase`,
            );
            assert.equal(await group.getByText("No tasks or work items recorded yet.").first().isVisible(), true,
              `${at}: ${name} keeps its one empty sentence`);
          }
          const refreshTotals = view.locator(`[data-project-scope="${s.refresh.id}"] [data-count-scope]`).first();
          assert.deepEqual(
            (await measureTallyList(refreshTotals, `${at} Website Refresh totals`))
              .map((cell) => [cell.label, cell.tone]),
            [["Open", "neutral"], ["In progress", "info"], ["Waiting", "warning"], ["Done", "success"]],
            `${at}: Website Refresh keeps its four desktop totals`,
          );
        });
      }
      // D4: an open work item makes Pricing Study populated again, so its totals
      // return and its empty sentence goes while the other two groups stay as
      // they were, and at the desktop width every group keeps its totals.
      const item = await server.store.createItem({
        clientId: s.client.id,
        engagementId: s.engagement.id,
        projectId: s.study.id,
        kind: "question",
        title: "Which plan?",
        state: "open",
      });
      const revisited = await send(server.origin, path);
      assert.equal(revisited.status, 200);
      const after = readRecord(revisited.body);
      const afterWork = after.section("Work");
      const studyGroup = after.projectGroup(afterWork.element, s.study.id);
      assert.deepEqual(
        after.tally(studyGroup.element).pairs.map((pair) => [pair.count, pair.label]),
        [[0, "Open"], [0, "In progress"], [0, "Waiting"], [0, "Done"]],
        "Pricing Study counts four zero task counts again",
      );
      assert.equal(after.tally(studyGroup.element).openItems, "1 open work item");
      const markedAfter = after.page
        .within(afterWork.element, "data-project-scope")
        .filter((element) => element.attrs.some((entry) => entry.name === "data-project-empty"))
        .map((element) => attrOf(element, "data-project-scope"));
      assert.deepEqual(markedAfter, [s.guide.id, s.plan.id],
        "Pricing Study carries no empty marker once it holds work, and the two remaining empty groups stay marked");
      for (const [id, name] of expected.slice(2)) {
        const group = after.projectGroup(afterWork.element, id);
        assert.equal(group.text.includes("No tasks or work items recorded yet."), true, `${name} keeps its empty sentence`);
        assert.deepEqual(after.tally(group.element).pairs.map((pair) => pair.count), [0, 0, 0, 0],
          `${name} keeps its desktop zero totals`);
      }
      assert.match(after.row(item.id).title, /Which plan\?/, "Pricing Study shows its new open work item row");
      assert.equal(after.section("Work").text.includes("1 open work item"), true,
        "the engagement-wide item total follows the new item");
      await atEachViewport(server.origin, path, async (view, width, theme, at) => {
        const group = view.locator(`[data-project-scope="${s.study.id}"]`).first();
        const totals = group.locator("ul[data-count-scope]").first();
        assert.equal(await totals.isVisible(), true, `${at}: Pricing Study shows its totals again`);
        assert.deepEqual(
          (await measureTallyList(totals, `${at} Pricing Study totals`)).map((cell) => cell.label),
          ["Open", "In progress", "Waiting", "Done"],
          `${at}: Pricing Study words all four counts`,
        );
        assert.equal(await group.getByText("No tasks or work items recorded yet.").count(), 0,
          `${at}: Pricing Study states no empty sentence once it holds work`);
        assert.equal(await group.locator(`[data-row-content][data-record-id="${item.id}"]`).first().isVisible(), true,
          `${at}: Pricing Study shows its open work item row`);
        for (const [id, name] of expected.slice(2)) {
          const empty = view.locator(`[data-project-scope="${id}"]`).first();
          const totalsBlock = empty.locator("[data-tally-block=project]").first();
          assert.equal(await totalsBlock.isVisible(), width > 560, `${at}: ${name}'s totals follow the width`);
          assert.equal(await empty.getByText("No tasks or work items recorded yet.").first().isVisible(), true,
            `${at}: ${name} keeps its empty sentence`);
        }
      });
      const refreshAfter = after.projectGroup(afterWork.element, s.refresh.id);
      assert.deepEqual(
        after.tally(refreshAfter.element).pairs.map((pair) => [pair.count, pair.label]),
        [[0, "Open"], [0, "In progress"], [0, "Waiting"], [1, "Done"]],
        "Website Refresh keeps its unchanged finished-only totals",
      );
    } finally {
      await server.close();
    }
  });

  it("D2: lines up the Work and Meetings bands, headings, icons and Work's actions at 1366 px", async () => {
    const server = await running();
    try {
      const s = await populated(server.store);
      assert.equal(s.engagement.id, "engagement-1", "the first engagement is engagement-1");
      await assertEngagementPanelAlignment(
        server.origin,
        `/engagements/${s.engagement.id}`,
        "the populated engagement",
      );
    } finally {
      await server.close();
    }
  });

  it("reads the project detail's objective, own work and one Kickoff in each Meetings history", async () => {
    const server = await running();
    try {
      const s = await populated(server.store);
      const projectPage = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(projectPage.status, 200);
      const projectRecord = readRecord(projectPage.body);
      assert.equal(projectRecord.title(), "Prototype");
      const details = projectRecord.section("Details");
      assert.match(details.text, /Prepare launch/, "Details states the stored objective");
      const detailsTally = projectRecord.tally(details.element);
      assert.deepEqual(
        detailsTally.pairs.map((pair) => [pair.count, pair.label]),
        [
          [8, "Open"],
          [0, "In progress"],
          [0, "Waiting"],
          [0, "Done"],
        ],
        "Details counts the project's own open tasks above their written labels",
      );
      assert.equal(detailsTally.openItems, "1 open work item", "Details counts the project's open work item");
      // Details then Work then Meetings then Record management, unchanged.
      assert.deepEqual(projectRecord.sectionTitles(), [
        "Details",
        "Work",
        "Meetings",
        "Record management",
      ]);
      // The project's Work holds its own eight tasks and its work item.
      const work = projectRecord.section("Work");
      assert.deepEqual(
        projectRecord.rowTuples(work.element).map((row) => row[0]),
        ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5", "Draft 6", "Draft 7", "Draft 8", "Access"],
      );
      // Kickoff appears once in the project's Meetings and once in the
      // engagement's inclusive Meetings, each with its date, detail and Edit.
      const expectedRow = [
        "Kickoff",
        `/meetings/${s.meeting.id}`,
        `/meetings/${s.meeting.id}/edit`,
      ];
      const projectMeetings = projectRecord.section("Meetings");
      assert.deepEqual(projectRecord.rowTuples(projectMeetings.element), [expectedRow]);
      assert.equal(projectMeetings.rows[0].datetime, "2026-03-01");
      const engagementRecord = readRecord(
        (await send(server.origin, `/engagements/${s.engagement.id}`)).body,
      );
      const engagementMeetings = engagementRecord.section("Meetings");
      assert.deepEqual(engagementRecord.rowTuples(engagementMeetings.element), [expectedRow]);
      assert.equal(engagementMeetings.rows[0].datetime, "2026-03-01");
      assert.ok(!engagementRecord.section("Work").text.includes("Kickoff"));
      // The project page composes its panels by the placement Chromium gives
      // the markers it serves: at the laptop width Details and Meetings stack in
      // the left column, Work runs down the right beside them, and management
      // spans the row below both. Restoring the base placement — every panel in
      // document order, one column after another — fails here.
      await assertProjectPlacement(server.origin, `/projects/${s.project.id}`, "Prototype");
    } finally {
      await server.close();
    }
  });
});


describe("hierarchy: project task deadlines on phones", () => {
  /**
   * The approved example workspace: Northwind Advisory, its Spring Planning
   * Review engagement and the Website Refresh project holding the issue's four
   * dated tasks in stored order. The reference day is local noon on 18 Dec
   * 2026, so task-1 is Overdue, tasks 2 and 3 are Due soon and the done task-4
   * carries no urgency.
   */
  const EXAMPLE = [
    {
      id: "task-1",
      title: "Draft the quarterly plan",
      owner: "Sam Rivera",
      initials: "SR",
      priority: "Low",
      status: "Open",
      statusValue: "open",
      date: "Wed 16 Dec 2026",
      datetime: "2026-12-16",
      urgency: "Overdue",
      tone: "--danger-bg",
      ink: "--danger-text",
    },
    {
      id: "task-2",
      title: "Confirm the workshop agenda",
      owner: "Sam Rivera 2",
      initials: "SR",
      priority: "Normal",
      status: "In progress",
      statusValue: "in_progress",
      date: "Fri 18 Dec 2026",
      datetime: "2026-12-18",
      urgency: "Due soon",
      tone: "--info-bg",
      ink: "--info-text",
    },
    {
      id: "task-3",
      title: "Wait for the signed scope",
      owner: "Sam Rivera 3",
      initials: "SR",
      priority: "High",
      status: "Waiting",
      statusValue: "waiting",
      date: "Mon 21 Dec 2026",
      datetime: "2026-12-21",
      urgency: "Due soon",
      tone: "--info-bg",
      ink: "--info-text",
    },
    {
      id: "task-4",
      title: "Prepare the year-end review",
      owner: "Sam Rivera 4",
      initials: "SR",
      priority: "Low",
      status: "Done",
      statusValue: "done",
      date: "Sun 17 Jan 2027",
      datetime: "2027-01-17",
      urgency: "",
      tone: "",
      ink: "",
    },
  ] as const;

  async function websiteRefresh(store: Store): Promise<void> {
    const client = await store.createClient({ name: "Northwind Advisory" });
    const engagement = await store.createEngagement({
      clientId: client.id,
      name: "Spring Planning Review",
    });
    const project = await store.createProject({
      engagementId: engagement.id,
      name: "Website Refresh",
    });
    assert.equal(project.id, "project-1", "the project takes the first id");
    const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
    const created = await Promise.all(
      EXAMPLE.map((row) =>
        store.createTask({
          ...base,
          title: row.title,
          owner: row.owner,
          priority: row.priority.toLowerCase() as "low" | "normal" | "high",
          status: row.statusValue,
          dueDate: row.datetime,
        }),
      ),
    );
    assert.deepEqual(
      created.map((task) => task.id),
      EXAMPLE.map((row) => row.id),
      "the four tasks are stored in the issue's order",
    );
  }

  /** One row's measured geometry, as Chromium laid it out. */
  async function measureRow(view: BrowserPage, id: string) {
    const row = view.locator(`[data-record-panel="Work"] [data-row-content][data-record-id="${id}"]`);
    assert.equal(await row.count(), 1, `the project page draws ${id} once`);
    return await row.evaluate((element) => {
      const box = (rect: DOMRect) => ({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      });
      const rectOf = (root: Element, selector: string) => {
        const found = root.querySelector(selector);
        return found === null ? null : box(found.getBoundingClientRect());
      };
      const fragmentsOf = (root: Element): typeof rects => {
        const rects: { left: number; top: number; right: number; bottom: number; width: number; height: number }[] = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if ((node.textContent ?? "").trim() === "") continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const part of Array.from(range.getClientRects())) {
            if (part.width > 0 && part.height > 0) rects.push(box(part));
          }
        }
        return rects;
      };
      const content = box(element.getBoundingClientRect());
      const facts = element.querySelector("[data-row-facts]")!;
      const deadline = facts.querySelector(".deadline");
      const date = facts.querySelector("[data-row-date]")!;
      const time = date.querySelector("time")!;
      const titleAnchor = element.querySelector("[data-row-title] a:not([href$='/edit'])")!;
      const pencil = element.querySelector("[data-row-title] a[href$='/edit']")!;
      const urgency = facts.querySelector('[data-fact="urgency"]');
      const owner = facts.querySelector('[data-fact="owner"]')!;
      const priority = facts.querySelector('[data-fact="priority"]')!;
      const status = facts.querySelector('[data-fact="status"]')!;
      const avatar = owner.parentElement!.querySelector(".avatar") ?? owner.parentElement!;
      const panel = element.closest("[data-record-panel]")!;
      const rowItem = element.closest("li") ?? element;
      const rowStyle = getComputedStyle(element);
      const urgencyStyle = urgency === null ? null : getComputedStyle(urgency);
      return {
        content,
        contentEdges: {
          left: content.left,
          right: content.right - parseFloat(rowStyle.paddingRight),
        },
        panel: box(panel.getBoundingClientRect()),
        rowItem: box(rowItem.getBoundingClientRect()),
        rowScroll: {
          width: rowItem.scrollWidth,
          clientWidth: rowItem.clientWidth,
          contentScrollWidth: element.scrollWidth,
          contentClientWidth: element.clientWidth,
        },
        titleLine: box(element.querySelector("[data-row-title]")!.getBoundingClientRect()),
        factsLine: box(facts.getBoundingClientRect()),
        title: box(titleAnchor.getBoundingClientRect()),
        titleFragments: fragmentsOf(titleAnchor),
        titleText: (titleAnchor.textContent ?? "").trim(),
        titleHref: titleAnchor.getAttribute("href") ?? "",
        pencil: box(pencil.getBoundingClientRect()),
        pencilHref: pencil.getAttribute("href") ?? "",
        pencilName: (pencil.textContent ?? "").trim(),
        calendar: box(date.querySelector("svg")!.getBoundingClientRect()),
        date: box(date.getBoundingClientRect()),
        time: box(time.getBoundingClientRect()),
        timeFragments: fragmentsOf(time),
        timeText: (time.textContent ?? "").trim(),
        timeDateTime: time.getAttribute("datetime") ?? "",
        deadline: deadline === null ? null : box(deadline.getBoundingClientRect()),
        urgency:
          urgency === null
            ? null
            : {
                box: box(urgency.getBoundingClientRect()),
                fragments: fragmentsOf(urgency),
                text: (urgency.textContent ?? "").trim(),
                background: urgencyStyle!.backgroundColor,
                ink: urgencyStyle!.color,
              },
        owner: box(owner.getBoundingClientRect()),
        ownerFragments: fragmentsOf(owner),
        ownerText: (owner.textContent ?? "").trim(),
        avatar: box(avatar.getBoundingClientRect()),
        avatarText: (avatar.textContent ?? "").trim(),
        priority: box(priority.getBoundingClientRect()),
        priorityText: (priority.textContent ?? "").trim(),
        status: box(status.getBoundingClientRect()),
        statusText: (status.textContent ?? "").trim(),
        factsFragments: fragmentsOf(facts),
        viewport: { width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth },
      };
    });
  }

  /** True when a box paints with nonzero width and height. */
  function draws(box: { width: number; height: number }): boolean {
    return box.width > 0 && box.height > 0;
  }

  /** True when two boxes share no area beyond fractional rounding. */
  function clearOf(
    first: { left: number; top: number; right: number; bottom: number },
    second: { left: number; top: number; right: number; bottom: number },
  ): boolean {
    return (
      first.right <= second.left + LAYOUT_EPSILON ||
      first.left >= second.right - LAYOUT_EPSILON ||
      first.bottom <= second.top + LAYOUT_EPSILON ||
      first.top >= second.bottom - LAYOUT_EPSILON
    );
  }

  it("D1: places each project task's date beneath its title and its facts on the third line at 390 px in both themes", async () => {
    const server = await running();
    const restore = withSystemClock(() => new Date(2026, 11, 18, 12, 0, 0));
    try {
      await websiteRefresh(server.store);
      // The reader sees each stored record, its destinations and its complete
      // date exactly once in the Work panel's Tasks history.
      const page = await send(server.origin, "/projects/project-1");
      assert.equal(page.status, 200, "the project page answers");
      const record = readRecord(page.body);
      const work = record.section("Work");
      assert.deepEqual(
        record.groups(work.element).map((group) => group.title),
        ["Tasks"],
        "the populated Tasks history stays under its own heading",
      );
      const ACTIVE: readonly (typeof EXAMPLE)[number][] = EXAMPLE.filter(
        (row) => row["statusValue"] !== "done",
      );
      assert.deepEqual(
        record.group(work.element, "Tasks").rows.map((row) => row.id),
        ACTIVE.map((row) => row.id),
        "the Tasks list keeps the stored order of the active tasks",
      );
      // The done task is counted by its own switch and revealed on the
      // remembered choice, with its date and both destinations intact.
      const doneSwitch = readScopedHistorySwitch(record.page, record.group(work.element, "Tasks").element, "done");
      assert.equal(doneSwitch.label, "Show done 1", "the done task is counted behind Show done");
      assert.equal(doneSwitch.enabled, false, "Show done starts off");
      const shown = readRecord(
        (await send(server.origin, "/projects/project-1", undefined, "devmesh_show_done=1")).body,
      );
      const revealed = shown.revealedRows(shown.section("Work").element);
      assert.deepEqual(
        revealed.map((row) => row.id),
        ["task-4"],
        "the revealed history holds the done task alone",
      );
      assert.equal(revealed[0]?.datetime, "2027-01-17", "the revealed row keeps its machine-readable date");
      assert.ok(revealed[0]?.text.includes("Sun 17 Jan 2027"), "the revealed row prints its readable date");
      assert.deepEqual(
        [revealed[0]?.detailHref, revealed[0]?.editHref],
        ["/tasks/task-4", "/tasks/task-4/edit"],
        "the revealed row keeps both its destinations",
      );
      for (const row of ACTIVE) {
        const title = record.rowTitleElement(row.id);
        assert.ok(title !== undefined, `${row.id} draws its linked title`);
        assert.equal(visibleText(title), row.title, `${row.id} names its stored title`);
        assert.equal(title.href, `/tasks/${row.id}`, `${row.id} links to its record`);
        const edit = record.rowEditElement(row.id);
        assert.ok(edit !== undefined, `${row.id} draws its pencil`);
        assert.equal(edit.href, `/tasks/${row.id}/edit`, `${row.id} pencil opens its edit form`);
        const read = record.row(row.id);
        assert.equal(read.datetime, row.datetime, `${row.id} keeps its machine-readable date`);
        assert.ok(read.text.includes(row.date), `${row.id} prints its full readable date`);
      }

      for (const theme of THEMES) {
        const at = `${theme} 390`;
        await browserFixture.withPage(
          { origin: server.origin, path: "/projects/project-1" },
          { width: 390, theme },
          async (view) => {
            const panel = recordPanel(view, "Work");
            assert.equal(await panel.count(), 1, `${at}: the Work panel is drawn once`);
            const tokens = await computedTokens(view, [
              "--danger-bg",
              "--danger-text",
              "--info-bg",
              "--info-text",
            ]);
            // The done task is revealed through the remembered Show done choice
            // so its deadline and finish line are measured in the same live
            // document as the active rows.
            await rememberHistory(view, server.origin, [["devmesh_show_done", "1"]]);
            const calendarStarts: number[] = [];
            let previousBottom = Number.NEGATIVE_INFINITY;
            for (const row of EXAMPLE) {
              const measured = await measureRow(view, row.id);
              const where = `${at} ${row.id}`;
              // The row's whole content stands inside the Work panel and the
              // page fits the viewport horizontally.
              for (const part of [
                measured.content,
                measured.title,
                measured.pencil,
                measured.calendar,
                measured.time,
                measured.owner,
                measured.avatar,
                measured.priority,
                measured.status,
              ]) {
                assert.ok(draws(part), `${where}: every part paints`);
                assert.ok(part.left >= measured.panel.left - LAYOUT_EPSILON, `${where}: a part starts inside the Work panel`);
                assert.ok(part.right <= measured.panel.right + LAYOUT_EPSILON, `${where}: a part ends inside the Work panel`);
              }
              for (const fragment of measured.factsFragments) {
                assert.ok(
                  fragment.left >= measured.contentEdges.left - LAYOUT_EPSILON &&
                    fragment.right <= measured.contentEdges.right + LAYOUT_EPSILON,
                  `${where}: a facts fragment sits inside the row's content edge (${fragment.left.toFixed(2)}–${fragment.right.toFixed(2)} vs ${measured.contentEdges.left.toFixed(2)}–${measured.contentEdges.right.toFixed(2)})`,
                );
              }
              assert.ok(
                measured.rowScroll.contentScrollWidth <= measured.rowScroll.contentClientWidth + LAYOUT_EPSILON,
                `${where}: the row never scrolls sideways`,
              );
              assert.ok(
                measured.rowItem.top >= previousBottom - LAYOUT_EPSILON,
                `${where}: the rows follow in stored order`,
              );
              previousBottom = measured.rowItem.bottom;
              // First line: the linked title and its named pencil share it,
              // the title first and the pencil clear of it.
              assert.ok(measured.titleLine.bottom <= measured.date.top + LAYOUT_EPSILON,
                `${where}: the title line sits directly above the date`);
              const pencilCentre = (measured.pencil.top + measured.pencil.bottom) / 2;
              assert.ok(
                pencilCentre >= measured.title.top - 4 && pencilCentre <= measured.title.bottom + 4,
                `${where}: the title and pencil share the first line`,
              );
              assert.ok(measured.title.right <= measured.pencil.left + LAYOUT_EPSILON,
                `${where}: the pencil rides after the title, unobstructed`);
              assert.ok(measured.pencil.right <= measured.contentEdges.right + LAYOUT_EPSILON,
                `${where}: the pencil stays inside the row`);
              assert.equal(measured.titleText, row.title, `${where}: the complete title is printed`);
              assert.equal(measured.titleHref, `/tasks/${row.id}`, `${where}: the title destination`);
              assert.equal(measured.pencilHref, `/tasks/${row.id}/edit`, `${where}: the pencil destination`);
              assert.equal(measured.pencilName, `Edit ${row.title}`, `${where}: the pencil is named for its record`);
              // Second line: the calendar and the full date start at the same
              // leading edge directly beneath the title.
              assert.ok(
                Math.abs(measured.calendar.left - measured.title.left) <= LAYOUT_EPSILON,
                `${where}: the calendar starts at the title's leading edge (${measured.calendar.left.toFixed(2)} vs ${measured.title.left.toFixed(2)})`,
              );
              assert.ok(
                Math.abs(measured.date.left - measured.calendar.left) <= LAYOUT_EPSILON,
                `${where}: the date starts at the calendar's leading edge`,
              );
              calendarStarts.push(measured.calendar.left);
              assert.ok(measured.calendar.right <= measured.time.left + LAYOUT_EPSILON,
                `${where}: the calendar stands beside its date`);
              assert.ok(Math.abs(measured.time.top - measured.calendar.top) <= 4,
                `${where}: the calendar and the date share one line`);
              assert.equal(measured.timeFragments.length, 1, `${where}: the date stays on one line`);
              assert.equal(measured.timeText, row.date, `${where}: the full date is printed`);
              assert.equal(measured.timeDateTime, row.datetime, `${where}: the stored date is kept`);
              // The urgency sits beside its own date on that same line, or is
              // absent for the done task whose date is alone there.
              if (row.urgency === "") {
                assert.equal(measured.urgency, null, `${where}: no urgency is shown`);
              } else {
                assert.ok(measured.urgency !== null, `${where}: the urgency is shown`);
                const urgency = measured.urgency!;
                assert.equal(urgency.text, row.urgency, `${where}: the urgency words the deadline`);
                assert.ok(draws(urgency.box), `${where}: the urgency paints`);
                assert.ok(urgency.box.left >= measured.time.right - LAYOUT_EPSILON,
                  `${where}: the urgency sits after its date`);
                assert.ok(
                  urgency.box.top >= measured.date.top - 4 && urgency.box.bottom <= measured.date.bottom + 4,
                  `${where}: the urgency shares the date's line`,
                );
                assert.ok(
                  sameComputedColor(urgency.background, tokens.colors[row.tone]!),
                  `${where}: the urgency takes its ${row.tone} tone (${urgency.background} vs ${tokens.colors[row.tone]})`,
                );
                assert.ok(
                  sameComputedColor(urgency.ink, tokens.colors[row.ink]!),
                  `${where}: the urgency words its tone's ink`,
                );
              }
              // Third line: the owner with initials, the priority and the
              // status share the line beneath the date, the status at the
              // trailing edge of the remaining facts.
              const facts = [measured.owner, measured.avatar, measured.priority, measured.status];
              for (const part of facts) {
                assert.ok(part.top >= measured.date.bottom - LAYOUT_EPSILON,
                  `${where}: a metadata part sits on the line below the date`);
                assert.ok(part.left >= measured.contentEdges.left - LAYOUT_EPSILON &&
                  part.right <= measured.contentEdges.right + LAYOUT_EPSILON,
                  `${where}: a metadata part sits inside the row's content edge`);
              }
              const tops = facts.map((part) => part.top);
              const bottoms = facts.map((part) => part.bottom);
              assert.ok(Math.max(...tops) - Math.min(...tops) <= 4,
                `${where}: the owner, priority and status share one line (tops ${tops.map((one) => one.toFixed(1)).join(", ")})`);
              assert.ok(Math.min(...bottoms) >= Math.max(...bottoms) - 8,
                `${where}: every metadata part sits in that one band`);
              assert.ok(
                measured.avatar.right <= measured.owner.left + LAYOUT_EPSILON &&
                  measured.avatar.left <= measured.owner.left + LAYOUT_EPSILON,
                `${where}: the initials lead the owner's name (avatar ${measured.avatar.left.toFixed(2)}–${measured.avatar.right.toFixed(2)} vs owner ${measured.owner.left.toFixed(2)}–${measured.owner.right.toFixed(2)})`,
              );
              assert.equal(measured.avatarText, row.initials, `${where}: the initials are printed`);
              assert.equal(measured.ownerText, row.owner, `${where}: the whole owner name is printed`);
              assert.ok(measured.ownerFragments.every((fragment) =>
                fragment.left >= measured.contentEdges.left - LAYOUT_EPSILON &&
                fragment.right <= measured.contentEdges.right + LAYOUT_EPSILON,
              ), `${where}: the owner's name wraps inside the row without clipping`);
              assert.ok(measured.priorityText.includes(row.priority), `${where}: the priority word is shown`);
              assert.equal(measured.statusText, row.status, `${where}: the status word is shown`);
              assert.ok(Math.abs(measured.status.right - measured.contentEdges.right) <= LAYOUT_EPSILON,
                `${where}: the status takes the trailing edge of the facts (${measured.status.right.toFixed(2)} vs ${measured.contentEdges.right.toFixed(2)})`);
              assert.ok(measured.priority.right <= measured.status.left + LAYOUT_EPSILON,
                `${where}: the priority stays ahead of the status`);
              assert.ok(measured.owner.right <= measured.priority.left + LAYOUT_EPSILON,
                `${where}: the owner stays ahead of the priority`);
            }
            for (let index = 1; index < calendarStarts.length; index += 1) {
              assert.ok(
                Math.abs(calendarStarts[index]! - calendarStarts[0]!) <= LAYOUT_EPSILON,
                `${at}: every task's calendar shares one leading edge`,
              );
            }
            const scroll = await view.evaluate(() => ({
              width: window.innerWidth,
              scrollWidth: document.documentElement.scrollWidth,
            }));
            assert.ok(
              scroll.scrollWidth <= scroll.width + 1,
              `${at}: the project page fits the viewport horizontally (${scroll.scrollWidth} vs ${scroll.width})`,
            );
          },
        );
      }
    } finally {
      restore();
      await server.close();
    }
  });

  it("D2: keeps task-2's calendar and date together and its badge on the next line when only 170 px is available", async () => {
    const server = await running();
    const restore = withSystemClock(() => new Date(2026, 11, 18, 12, 0, 0));
    try {
      await websiteRefresh(server.store);
      const example = EXAMPLE[1];
      for (const theme of THEMES) {
        const at = `${theme} 170 px`;
        await browserFixture.withPage(
          { origin: server.origin, path: "/projects/project-1" },
          { width: 390, theme },
          async (view) => {
            const tokens = await computedTokens(view, ["--info-bg", "--info-text"]);
            const row = view.locator(
              `[data-record-panel="Work"] [data-row-content][data-record-id="${example.id}"]`,
            );
            assert.equal(await row.count(), 1, `${at}: task-2 is drawn once`);
            // Only this row's content box is constrained; the emitted
            // stylesheet is untouched.
            await row.evaluate((element) => {
              (element as HTMLElement).style.width = "170px";
            });
            const width = await row.evaluate((element) => element.getBoundingClientRect().width);
            assert.ok(Math.abs(width - 170) <= LAYOUT_EPSILON, `${at}: the row offers 170 px (${width})`);
            const measured = await measureRow(view, example.id);
            assert.ok(Math.abs(measured.content.width - 170) <= LAYOUT_EPSILON,
              `${at}: the measured content is 170 px wide`);
            const edges = { left: measured.content.left, right: measured.content.left + 170 };
            // The complete title wraps inside the narrow row, above the date.
            assert.equal(
              measured.titleFragments.map((fragment) => fragment.left >= edges.left - LAYOUT_EPSILON &&
                fragment.right <= edges.right + LAYOUT_EPSILON).every(Boolean),
              true,
              `${at}: the whole title wraps inside the narrowed row`,
            );
            const titleLines = new Set(measured.titleFragments.map((fragment) => Math.round(fragment.top)));
            assert.ok(titleLines.size >= 2, `${at}: the long title wraps onto more than one line (${titleLines.size})`);
            assert.equal(
              measured.titleFragments.map(() => "").length > 0 &&
                measured.titleText === example.title,
              true,
              `${at}: the complete title is still written`,
            );
            assert.ok(measured.titleLine.bottom <= measured.date.top + LAYOUT_EPSILON,
              `${at}: the date follows beneath the wrapped title`);
            // The pencil keeps its own space beside the wrapped title.
            assert.ok(draws(measured.pencil), `${at}: the pencil paints`);
            assert.ok(measured.pencil.left >= measured.title.right - LAYOUT_EPSILON ||
              measured.title.right <= measured.pencil.left + LAYOUT_EPSILON,
              `${at}: the pencil stays clear of the title`);
            assert.ok(measured.pencil.right <= edges.right + LAYOUT_EPSILON,
              `${at}: the pencil stays inside the narrowed row`);
            assert.ok(measured.pencil.left >= edges.left - LAYOUT_EPSILON,
              `${at}: the pencil stays inside the leading edge`);
            assert.equal(measured.pencilHref, `/tasks/${example.id}/edit`, `${at}: the pencil destination`);
            assert.equal(measured.pencilName, `Edit ${example.title}`, `${at}: the pencil keeps its name`);
            // The calendar and the whole date stay together on one line.
            assert.equal(measured.timeFragments.length, 1, `${at}: the date stays on one line`);
            assert.ok(measured.calendar.right <= measured.time.left + LAYOUT_EPSILON,
              `${at}: the calendar stays beside the date`);
            assert.ok(Math.abs(measured.time.top - measured.calendar.top) <= 4,
              `${at}: the calendar shares the date's line`);
            assert.equal(measured.timeText, example.date, `${at}: the whole date is printed`);
            assert.equal(measured.timeDateTime, example.datetime, `${at}: the stored date is kept`);
            assert.ok(measured.time.left >= edges.left - LAYOUT_EPSILON &&
              measured.time.right <= edges.right + LAYOUT_EPSILON,
              `${at}: the date stays inside the narrowed row`);
            assert.ok(measured.calendar.left >= edges.left - LAYOUT_EPSILON,
              `${at}: the calendar stays inside the narrowed row`);
            // The intact badge moves as a whole onto the next line, ahead of
            // the owner, the priority and the status.
            assert.ok(measured.urgency !== null, `${at}: the urgency badge is drawn`);
            const urgency = measured.urgency!;
            assert.equal(urgency.text, example.urgency, `${at}: the badge keeps its word`);
            assert.ok(urgency.fragments.length >= 1, `${at}: the badge paints text`);
            assert.ok(Math.max(...urgency.fragments.map((one) => one.top)) -
              Math.min(...urgency.fragments.map((one) => one.top)) <= 4,
              `${at}: the badge stays whole on one line`);
            assert.ok(urgency.box.top >= measured.date.bottom - LAYOUT_EPSILON,
              `${at}: the badge starts on the line beneath the date (${urgency.box.top.toFixed(2)} vs ${measured.date.bottom.toFixed(2)})`);
            assert.ok(Math.abs(urgency.box.left - measured.date.left) <= LAYOUT_EPSILON,
              `${at}: the badge takes the leading edge beneath the date`);
            assert.ok(urgency.box.right <= edges.right + LAYOUT_EPSILON,
              `${at}: the whole badge fits inside the row`);
            assert.ok(draws(urgency.box), `${at}: the badge paints`);
            assert.ok(
              sameComputedColor(urgency.background, tokens.colors["--info-bg"]!),
              `${at}: the badge keeps its information tone (${urgency.background})`,
            );
            assert.ok(sameComputedColor(urgency.ink, tokens.colors["--info-text"]!),
              `${at}: the badge keeps its information ink`);
            // The owner, the priority and the status follow below the badge,
            // each fully visible and clear of the others.
            for (const [name, part] of [
              ["the owner", measured.owner],
              ["the initials", measured.avatar],
              ["the priority", measured.priority],
              ["the status", measured.status],
            ] as const) {
              assert.ok(draws(part), `${at}: ${name} paints`);
              assert.ok(part.top >= urgency.box.bottom - LAYOUT_EPSILON,
                `${at}: ${name} follows beneath the badge`);
              assert.ok(part.left >= edges.left - LAYOUT_EPSILON &&
                part.right <= edges.right + LAYOUT_EPSILON,
                `${at}: ${name} stays inside the narrowed row`);
            }
            for (const fragment of measured.ownerFragments) {
              assert.ok(fragment.left >= edges.left - LAYOUT_EPSILON &&
                fragment.right <= edges.right + LAYOUT_EPSILON,
                `${at}: the whole owner name stays inside the narrowed row`);
            }
            assert.equal(measured.ownerText, example.owner, `${at}: the whole owner name is printed`);
            assert.equal(measured.avatarText, example.initials, `${at}: the initials are printed`);
            assert.ok(measured.priorityText.includes(example.priority), `${at}: the priority word is printed`);
            assert.equal(measured.statusText, example.status, `${at}: the status word is printed`);
            for (const other of [measured.owner, measured.avatar, measured.priority, measured.status]) {
              assert.ok(clearOf(urgency.box, other), `${at}: the badge stays clear of the facts beneath it`);
            }
            for (const [first, second] of [
              [measured.owner, measured.priority],
              [measured.priority, measured.status],
            ] as const) {
              assert.ok(
                clearOf(first, second) || Math.abs(first.top - second.top) > 4,
                `${at}: the facts stay clear of one another`,
              );
            }
            assert.ok(
              measured.rowScroll.contentScrollWidth <= measured.rowScroll.contentClientWidth + LAYOUT_EPSILON,
              `${at}: nothing overflows the narrowed row sideways (${measured.rowScroll.contentScrollWidth} vs ${measured.rowScroll.contentClientWidth})`,
            );
          },
        );
      }
    } finally {
      restore();
      await server.close();
    }
  });
});
