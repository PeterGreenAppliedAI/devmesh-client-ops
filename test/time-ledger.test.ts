/**
 * The Time ledger's data-driven lists: Drafts to confirm, Unbilled by client
 * and This week by day, with their shared editors, the temporary manual entry
 * dialog and the fragment presentation a stopped timer draft opens by.
 *
 * Every case renders the real shared shell through `renderPage`, serves its
 * headers and the one shared stylesheet in headless Chromium and reads the page
 * as a person does: visible text, accessible controls, link targets and the
 * ledger's own data hooks. Raw HTML assertions are reserved for escaping.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { renderPage } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor, type LayoutContext } from "../src/layout.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { renderTimeLedger, actualDuration, ledgerDollars } from "../src/time-ledger.ts";
import { timeRoutes } from "../src/time-routes.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import {
  browserStyles,
  computedContrast,
  focusedStyle,
  isPaintedColor,
  withDetachedPage,
  type BrowserFixture,
  type BrowserPage,
} from "./browser-styles.ts";

const browserFixture: BrowserFixture = browserStyles();

/** Friday December 18, 2026: the reference date every case reads. */
const NOW = new Date("2026-12-18T10:00:00.000Z");
const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Both requested widths in both colour schemes for the layout and hover checks. */
const LAYOUT_VIEWPORTS = [
  { width: 390, theme: "light" },
  { width: 390, theme: "dark" },
  { width: 1366, theme: "light" },
  { width: 1366, theme: "dark" },
] as const;

/** One rectangle as the browser laid it out, in CSS pixels. */
interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** The Drafts header as a person sees it: its heading text, chip and header space. */
interface DraftHeader {
  readonly heading: string;
  readonly chip: string;
  readonly label: Rect;
  readonly chipBox: Rect;
  readonly contentLeft: number;
  readonly contentRight: number;
  readonly visible: boolean;
}

/** Measure the Drafts heading and its count chip against the panel header's content edge. */
async function readDraftHeader(page: BrowserPage, prefix: string): Promise<DraftHeader> {
  return await page.locator(`[data-ledger-drafts="${prefix}"]`).evaluate((panel) => {
    const heading = panel.querySelector("h2");
    const chip = panel.querySelector("[data-draft-count]");
    if (heading === null || chip === null) throw new Error("the drafts panel draws a heading and a count chip");
    const label = heading.querySelector("span") ?? heading;
    const range = document.createRange();
    range.selectNodeContents(label);
    const rects = Array.from(range.getClientRects()).filter((entry) => entry.width > 0 && entry.height > 0);
    if (rects.length === 0) throw new Error("the drafts heading has visible text");
    const pane = heading.parentElement ?? heading;
    const paneBox = pane.getBoundingClientRect();
    const paneStyle = getComputedStyle(pane);
    return {
      heading: heading.textContent?.trim() ?? "",
      chip: chip.textContent?.trim() ?? "",
      label: {
        left: Math.min(...rects.map((entry) => entry.left)),
        top: Math.min(...rects.map((entry) => entry.top)),
        right: Math.max(...rects.map((entry) => entry.right)),
        bottom: Math.max(...rects.map((entry) => entry.bottom)),
        width: Math.max(...rects.map((entry) => entry.right)) - Math.min(...rects.map((entry) => entry.left)),
        height: Math.max(...rects.map((entry) => entry.bottom)) - Math.min(...rects.map((entry) => entry.top)),
      },
      chipBox: {
        left: chip.getBoundingClientRect().left,
        top: chip.getBoundingClientRect().top,
        right: chip.getBoundingClientRect().right,
        bottom: chip.getBoundingClientRect().bottom,
        width: chip.getBoundingClientRect().width,
        height: chip.getBoundingClientRect().height,
      },
      contentLeft: paneBox.left + Number.parseFloat(paneStyle.paddingLeft || "0"),
      contentRight: paneBox.right - Number.parseFloat(paneStyle.paddingRight || "0"),
      visible: chip.getBoundingClientRect().width > 0,
    };
  });
}

/**
 * Serve the registered Time page to a browser whose clock is held at the
 * supplied instant, so the running timer's idle prompt cannot open over the
 * heading while the heading controls are exercised.
 */
async function withServedTimePage<T>(
  server: { readonly origin: string },
  viewport: { readonly width: number; readonly theme: "light" | "dark" },
  at: Date,
  run: (page: BrowserPage) => Promise<T>,
): Promise<T> {
  return await browserFixture.withPage({ origin: server.origin, path: "/time" }, viewport, async (page) => {
    await page.clock.install({ time: at });
    await page.clock.pauseAt(at);
    return await run(page);
  });
}

/** The visible Log time label's ink and the first painted colour behind it. */
async function readHoveredInk(link: ReturnType<BrowserPage["locator"]>): Promise<{ readonly foreground: string; readonly background: string }> {
  return await link.evaluate((anchor) => {
    const label = Array.from(anchor.querySelectorAll("span")).find((span) => span.textContent?.trim() === "Log time") ?? anchor;
    let background = "";
    for (let node: Element | null = label; node !== null; node = node.parentElement) {
      const colour = getComputedStyle(node).backgroundColor;
      if (colour !== "" && colour !== "transparent" && colour !== "rgba(0, 0, 0, 0)") {
        background = colour;
        break;
      }
    }
    return { foreground: getComputedStyle(label).color, background };
  });
}

interface Clock {
  set(instant: string): void;
  now: () => Date;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-ledger-"));
  roots.push(dir);
  return dir;
}

async function freshStore(at = "2026-12-18T08:00:00.000Z"): Promise<{ store: Store; clock: Clock }> {
  let current = Date.parse(at);
  const clock: Clock = {
    set(instant: string) {
      current = Date.parse(instant);
    },
    now: () => new Date(current),
  };
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  return { store, clock };
}

/** North with one billable engagement at $100/h and South with one at $100/h. */
async function twoClients(): Promise<{ store: Store; clock: Clock }> {
  const opened = await freshStore();
  const { store } = opened;
  await store.createClient({ name: "Northwind Advisory" });
  await store.createClient({ name: "Southbank Studio" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-2", name: "Brand Audit", hourlyRate: 100, roundingRule: "quarter_hour" });
  return opened;
}

function ledgerLayout(snapshot: Snapshot): LayoutContext {
  return { ...layoutContextFor("/time", snapshot), editor: true };
}

function rendered(snapshot: Snapshot, prefix = "ledger") {
  const ledger = renderTimeLedger({ snapshot, now: NOW, prefix });
  return renderPage("Time", ledger.body, { ...ledgerLayout(snapshot), renderHeading: ledger.renderHeading });
}

/** Serve the rendered document and the one shared sheet in the browser. */
async function openPage(page: BrowserPage, page1: ReturnType<typeof renderPage>, origin = "http://time-ledger.test"): Promise<void> {
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      await route.fulfill({ status: 200, headers: { ...page1.headers }, body: page1.html });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/css; charset=utf-8" }, body: UI_STYLE });
      return;
    }
    if (url.pathname === "/favicon.ico") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.abort();
  });
  await page.goto(`${origin}/`, { waitUntil: "load" });
}

/** The shared sample week: North's three unbilled billable entries and South's two. */
async function unbilledWeek(): Promise<{ store: Store; clock: Clock }> {
  const opened = await twoClients();
  const { store } = opened;
  const north = [
    ["2026-12-14", 240, "Quarterly planning", "prep", "billable"],
    ["2026-12-16", 180, "Workshop preparation", "prep", "billable"],
    ["2026-12-18", 90, "Year-end review", "meeting", "billable"],
  ] as const;
  for (const [date, minutes, description, kind, type] of north) {
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date, minutes, kind, type,
      description, state: "confirmed", source: "manual",
    });
  }
  const south = [
    ["2026-12-15", 240, "Website research", "research", "billable"],
    ["2026-12-17", 240, "Homepage build", "build", "billable"],
  ] as const;
  for (const [date, minutes, description, kind, type] of south) {
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date, minutes, kind, type,
      description, state: "confirmed", source: "manual",
    });
  }
  await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
  return opened;
}

describe("time ledger", () => {
  it("formats actual durations and grouped dollars", () => {
    assert.equal(actualDuration(50), "50 min");
    assert.equal(actualDuration(735), "12 h 15 min");
    assert.equal(actualDuration(240), "4 h");
    assert.equal(ledgerDollars(1650), "$1,650");
    assert.equal(ledgerDollars(850), "$850");
    assert.equal(ledgerDollars(12.5), "$12.50");
  });

  it("D1: the drafts panel shows count, order, hours, source and the clock warning", async () => {
    const { store, clock } = await twoClients();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-17", minutes: 50, kind: "prep",
      type: "billable", description: "Prepare the workshop agenda", state: "draft", source: "assistant",
    });
    clock.set("2026-12-16T07:00:00.000Z");
    await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "build" });
    clock.set("2026-12-16T19:15:00.000Z");
    const stopped = await store.stopTimer({ description: "Build the homepage layout" });
    assert.equal(stopped.entry.minutes, 735, "the seeded draft is the long timer session");
    const page = rendered(store.snapshot());
    for (const viewport of LAYOUT_VIEWPORTS) {
      const where = `${viewport.width}px ${viewport.theme}`;
      await withDetachedPage(viewport, async (browser) => {
        await openPage(browser, page);
        assert.equal(await browser.locator("[data-draft-count]").innerText(), "2", `${where}: the count chip shows two drafts`);
        assert.equal(await browser.locator("[data-draft-count]").getAttribute("data-draft-count"), "2");
        // The heading names the group and the chip sits immediately beside it on
        // the same line, leaving the rest of the header space unused.
        assert.equal(
          await browser.locator("[data-ledger-drafts]").getByRole("heading", { name: "Drafts to confirm" }).isVisible(),
          true,
          `${where}: the Drafts heading is visible`,
        );
        const header = await readDraftHeader(browser, "ledger");
        assert.equal(header.heading, "Drafts to confirm", `${where}: the heading text`);
        assert.equal(header.chip, "2", `${where}: the chip reads two`);
        assert.equal(header.visible, true, `${where}: the chip is visible`);
        assert.ok(
          header.chipBox.top < header.label.bottom && header.chipBox.bottom > header.label.top,
          `${where}: the chip shares the heading's line (heading ${header.label.top}\u2013${header.label.bottom}, chip ${header.chipBox.top}\u2013${header.chipBox.bottom})`,
        );
        assert.ok(
          header.chipBox.left >= header.label.right - 0.5,
          `${where}: the chip clears the heading text (text ends ${header.label.right.toFixed(1)}, chip starts ${header.chipBox.left.toFixed(1)})`,
        );
        const gap = header.chipBox.left - header.label.right;
        const unused = header.contentRight - header.chipBox.right;
        assert.ok(gap <= 24, `${where}: the chip sits close to its heading (gap ${gap.toFixed(1)}px)`);
        assert.ok(
          gap < unused,
          `${where}: the gap is small against the unused header space (gap ${gap.toFixed(1)}px, unused ${unused.toFixed(1)}px)`,
        );
        assert.ok(header.chipBox.right <= header.contentRight + 1, `${where}: the chip stays inside the header`);
        assert.ok(header.label.left >= header.contentLeft - 1, `${where}: the heading starts at the header content edge`);
        const rows = browser.locator("[data-draft-entry]");
        assert.equal(await rows.count(), 2, "two draft rows");
        const ids = await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-draft-entry")));
        assert.equal(ids[0], "time-1", "the assistant draft is first in newest-date order");
        const first = rows.nth(0);
        assert.match(await first.innerText(), /Prepare the workshop agenda/u);
        assert.match(await first.innerText(), /Northwind Advisory · Prep · Assistant/u);
        assert.match(await first.innerText(), /50 min/u);
        assert.match(await first.innerText(), /0\.75 h rounded/u);
        const second = rows.nth(1);
        assert.match(await second.innerText(), /Build the homepage layout/u);
        assert.match(await second.innerText(), /Harbor Lane Studio|Northwind Advisory · Build · Timer/u);
        assert.match(await second.innerText(), /12 h 15 min/u);
        assert.match(await second.innerText(), /12\.25 h rounded/u);
        assert.equal(await second.locator("[data-draft-warning]").innerText(), "Over 12 h · Check end time");
      });
    }
  });

  it("D2: unbilled work groups by client with five editable rows and a combined total", async () => {
    const { store } = await unbilledWeek();
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const bands = browser.locator("[data-unbilled-client]");
      assert.equal(await bands.count(), 2, "two named client groups");
      assert.deepEqual(await bands.locator("h3").allInnerTexts(), ["Northwind Advisory", "Southbank Studio"]);
      assert.deepEqual(await bands.locator(".tl-client-tile").allInnerTexts(), ["NA", "SS"]);
      assert.equal(await browser.locator("[data-unbilled-client='client-1'] [data-client-hours]").innerText(), "8.5 h");
      assert.equal(await browser.locator("[data-unbilled-client='client-1'] [data-client-amount]").innerText(), "$850");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-hours]").innerText(), "8 h");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-amount]").innerText(), "$800");
      assert.equal(await browser.locator("[data-unbilled-entry]" ).count(), 5, "five editable rows");
      assert.equal(await browser.locator("[data-unbilled-edit]").count(), 5, "each row offers an edit pencil");
      const first = browser.locator("[data-unbilled-entry='time-1']");
      assert.match(await first.innerText(), /Quarterly planning/u);
      assert.match(await first.innerText(), /14 Dec · Prep · \$100\/h/u);
      assert.equal(
        await browser.locator("[data-unbilled-amount='time-1']").innerText(),
        "$400.00",
        "an individual row reads its exact charge in dollars and cents",
      );
      assert.equal(await browser.locator("[data-total-hours]").innerText(), "16.5 h");
      assert.equal(await browser.locator("[data-total-amount]").innerText(), "$1,650", "whole dollars are grouped");
      assert.equal(await browser.locator("[data-invoice-memo]").getAttribute("href"), "/time/invoice-memo");
    });
  });

  it("D3: this week by day opens today, expands Monday on demand and shows Sunday at 0 h", async () => {
    const { store } = await unbilledWeek();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: 30, kind: "admin",
      type: "admin_time", description: "Planning follow-up", state: "confirmed", source: "manual",
    });
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const friday = browser.locator("details[data-week-day='2026-12-18']");
      assert.equal(await friday.getAttribute("open"), "", "today's populated disclosure opens initially");
      assert.match(await friday.innerText(), /Year-end review/u);
      assert.match(await friday.innerText(), /1\.5 h/u);
      const monday = browser.locator("details[data-week-day='2026-12-14']");
      assert.equal(await monday.getAttribute("open"), null, "other populated days start closed");
      await monday.locator("summary").click();
      assert.equal(await monday.locator("[data-day-entry]").count(), 2, "Monday reveals both entries");
      assert.match(await monday.innerText(), /Quarterly planning/u);
      assert.match(await monday.innerText(), /4 h/u);
      assert.match(await monday.innerText(), /Planning follow-up/u);
      assert.match(await monday.innerText(), /0\.5 h/u);
      assert.match(await monday.innerText(), /Northwind Advisory · Admin time/u);
      const sunday = browser.locator("[data-week-day='2026-12-20']");
      assert.match(await sunday.innerText(), /Sunday/u);
      assert.match(await sunday.innerText(), /0 h/u);
      assert.equal(await sunday.getAttribute("data-day-empty"), "true", "an empty day is explicit and not expandable");
      assert.equal(await browser.locator("details[data-week-day]").count(), 5, "only populated days are disclosures");
    });
  });

  it("shares one editor per saved entry across the unbilled pencil and the daily entry", async () => {
    const { store } = await unbilledWeek();
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const editable = browser.locator("[data-unbilled-edit]").first();
      const target = await editable.getAttribute("popovertarget");
      const dayEntry = browser.locator("[data-day-entry='time-1']");
      assert.equal(await dayEntry.getAttribute("popovertarget"), target, "both rows open the same dialog");
      assert.equal(await browser.locator(`#${target}`).count(), 1, "the dialog exists once");
      await editable.click();
      const dialog = browser.locator(`#${target}`);
      assert.equal(await dialog.isVisible(), true, "the shared dialog opens");
      assert.match(await dialog.innerText(), /Edit time entry/u);
      assert.equal(await dialog.locator('[data-field="description"]').inputValue(), "Quarterly planning");
      assert.equal(await dialog.locator('[data-field="minutes"]').inputValue(), "240");
      assert.equal(await dialog.locator('[data-field="state"]').inputValue(), "confirmed");
      assert.equal(await dialog.getByRole("button", { name: "Save changes" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isVisible(), true);
      assert.equal(await dialog.locator("form").getAttribute("action"), "/time/time-1");
      assert.equal(await browser.locator("[data-dialog][data-mode='review']").count(), 5, "one dialog per editable saved entry");
    });
  });

  it("D3: opens Survey and Build draft dialogs with their own sources, previews a zero override in Survey, keeps the equal-price pair independent and saves or clears through the real entry action", async () => {
    const { store } = await freshStore();
    await store.createClient({ name: "Birch Studio", hourlyRate: 130 });
    await store.createClient({ name: "Harbor Lane" });
    await store.createEngagement({ clientId: "client-1", name: "Survey" });
    await store.createEngagement({ clientId: "client-2", name: "Build", hourlyRate: 80, roundingRule: "quarter_hour" });
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-17", minutes: 30, kind: "prep",
      type: "billable", description: "Inherited survey", state: "draft", source: "manual",
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-17", minutes: 30, kind: "build",
      type: "billable", description: "Inherited build", state: "draft", source: "manual",
    });
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: 60, kind: "prep",
      type: "billable", description: "Confirmed survey override", state: "confirmed", source: "manual", rate: 65,
    });
    await store.createClient({ name: "Northwind Advisory" });
    await store.createEngagement({ clientId: "client-3", name: "Annual Advisory Retainer", hourlyRate: 200, roundingRule: "half_hour" });
    await store.createTimeEntry({
      clientId: "client-3", engagementId: "engagement-3", date: "2026-12-19", minutes: 30, kind: "prep",
      type: "billable", description: "Inherited retainer", state: "draft", source: "manual",
    });
    await store.createTimeEntry({
      clientId: "client-3", engagementId: "engagement-3", date: "2026-12-19", minutes: 30, kind: "prep",
      type: "billable", description: "Explicit retainer", state: "draft", source: "manual", rate: 200,
    });
    const page = rendered(store.snapshot());
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const surveyTrigger = browser.locator("[data-draft-review='time-1']");
      const buildTrigger = browser.locator("[data-draft-review='time-2']");
      const surveyTarget = await surveyTrigger.getAttribute("popovertarget");
      const buildTarget = await buildTrigger.getAttribute("popovertarget");
      assert.notEqual(surveyTarget, buildTarget, "each draft opens its own compact editor");
      const survey = browser.locator(`#${surveyTarget}`);
      const build = browser.locator(`#${buildTarget}`);

      await surveyTrigger.click();
      assert.equal(await survey.isVisible(), true, "the Survey dialog opens");
      const surveyRate = survey.locator('[data-field="rate"]');
      assert.equal(await surveyRate.inputValue(), "", "the inherited Survey draft opens with a blank rate");
      assert.equal(
        (await survey.locator("[data-rate-source-title]").innerText()).trim(),
        "Client rate · $130.00 per hour",
        "the Survey source names the client rate kind and price",
      );
      assert.equal(
        (await survey.locator("[data-rate-source-owner]").innerText()).trim(),
        "Birch Studio",
        "the Survey source names the client that owns the price",
      );
      assert.equal(await survey.locator("[data-preview-amount]").innerText(), "$65.00", "the inherited preview uses the client price");
      await surveyRate.fill("0");
      assert.equal(await survey.locator("[data-preview-amount]").innerText(), "$0.00", "zero previews a monetary zero");
      assert.equal(await survey.locator("[data-preview-amount]").getAttribute("data-state"), "priced");
      await surveyRate.fill("80");
      assert.equal(await survey.locator("[data-preview-amount]").innerText(), "$40.00", "the override previews in the Survey dialog");
      await browser.keyboard.press("Escape");

      await buildTrigger.click();
      assert.equal(await build.isVisible(), true, "the Build dialog opens");
      assert.equal(await build.locator('[data-field="rate"]').inputValue(), "", "the Build draft opens blank");
      assert.equal(
        (await build.locator("[data-rate-source-title]").innerText()).trim(),
        "Engagement rate · $80.00 per hour",
        "the Build source names its own engagement price",
      );
      assert.equal((await build.locator("[data-rate-source-owner]").innerText()).trim(), "Build");
      assert.equal(await build.locator("[data-preview-amount]").innerText(), "$40.00", "the Build preview uses its own price");
      assert.equal(await surveyRate.inputValue(), "80", "the Survey dialog keeps its own value");
      await browser.keyboard.press("Escape");

      const inheritedTrigger = browser.locator("[data-draft-review='time-4']");
      const explicitTrigger = browser.locator("[data-draft-review='time-5']");
      const inheritedTarget = await inheritedTrigger.getAttribute("popovertarget");
      const explicitTarget = await explicitTrigger.getAttribute("popovertarget");
      assert.notEqual(inheritedTarget, explicitTarget, "the equal-price drafts open their own compact editors");
      const inherited = browser.locator(`#${inheritedTarget}`);
      const explicit = browser.locator(`#${explicitTarget}`);
      await inheritedTrigger.click();
      assert.equal(await inherited.isVisible(), true, "the inherited dialog opens");
      const inheritedRate = inherited.locator('[data-field="rate"]');
      assert.equal(await inheritedRate.inputValue(), "", "the inherited draft opens with an empty rate");
      assert.equal((await inherited.locator("[data-rate-source-title]").innerText()).trim(), "Engagement rate · $200.00 per hour");
      assert.equal((await inherited.locator("[data-rate-source-owner]").innerText()).trim(), "Annual Advisory Retainer");
      assert.equal(await inherited.locator("[data-preview-amount]").innerText(), "$100.00", "the inherited preview uses the engagement price");
      await inheritedRate.fill("80");
      assert.equal(await inherited.locator("[data-preview-amount]").innerText(), "$40.00", "the override previews in the inherited dialog");
      await browser.keyboard.press("Escape");
      await explicitTrigger.click();
      assert.equal(await explicit.isVisible(), true, "the explicit dialog opens");
      assert.equal(await explicit.locator('[data-field="rate"]').inputValue(), "200", "the explicit override stays 200");
      assert.equal((await explicit.locator("[data-rate-source-title]").innerText()).trim(), "Engagement rate · $200.00 per hour");
      assert.equal((await explicit.locator("[data-rate-source-owner]").innerText()).trim(), "Annual Advisory Retainer");
      assert.equal(await explicit.locator("[data-preview-amount]").innerText(), "$100.00", "the equal-price preview matches the inherited draft");
      await explicit.locator('[data-field="rate"]').fill("90");
      assert.equal(await explicit.locator("[data-preview-amount]").innerText(), "$45.00", "the second dialog previews independently");
      assert.equal(await inheritedRate.inputValue(), "80", "the first dialog keeps its own value");
      await browser.keyboard.press("Escape");

      // Save the Survey draft override through its own dialog action.
      await surveyTrigger.click();
      const controls = await survey.locator("form").first().evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[name="state"][value="draft"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
      await browser.keyboard.press("Escape");
      return controls;
    });
    assert.equal(seen.action, "/time/time-1");
    assert.equal(seen.fields.rate, "80");
    assert.equal(seen.fields.state, "draft");
    const table = timeRoutes(store, {});
    const matched = table.match(seen.action);
    assert.notEqual(matched, null, "the dialog posts to the entry's registered route");
    const route = table.route(matched!, "POST");
    assert.notEqual(route, undefined, "the entry route accepts POST");
    await route!.render({
      method: "POST",
      path: seen.action,
      origin: "http://127.0.0.1:3000",
      form: seen.fields,
      file: null,
    });
    const firstSaved = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1")!;
    assert.equal(firstSaved.rate, 80, "saving the Survey draft stores its $80 override");
    assert.equal(firstSaved.rateInherited, undefined);
    assert.equal(firstSaved.state, "draft");
    assert.equal(firstSaved.description, "Inherited survey");
    const secondStored = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-2")!;
    assert.equal(secondStored.rate, 80, "the Build draft keeps its inherited basis");
    assert.equal(secondStored.rateInherited, true);
    const inheritedStored = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-4")!;
    assert.equal(inheritedStored.rateInherited, true, "the equal-price inherited draft keeps its inherited basis");
    const explicitStored = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-5")!;
    assert.equal(explicitStored.rate, 200, "the equal-price explicit draft keeps its stored rate");
    assert.equal(explicitStored.rateInherited, undefined, "the equal-price explicit draft stores its own rate");

    // The confirmed Survey override clears to inherit Birch Studio's 130.
    const thirdBefore = JSON.stringify((store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-3"));
    const cleared = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const trigger = browser.locator("[data-unbilled-edit='time-3']");
      const target = await trigger.getAttribute("popovertarget");
      const dialog = browser.locator(`#${target}`);
      await trigger.click();
      assert.equal(await dialog.isVisible(), true, "the confirmed Survey override opens its edit dialog");
      const rate = dialog.locator('[data-field="rate"]');
      assert.equal(await rate.inputValue(), "65", "the explicit override opens literally");
      assert.equal(await dialog.locator("[data-preview-amount]").innerText(), "$65.00", "the opening amount is the historical charge");
      assert.equal(
        (await dialog.locator("[data-rate-source-title]").innerText()).trim(),
        "Client rate · $130.00 per hour",
        "the source names the current client fallback while the charge stays historical",
      );
      await rate.fill("");
      assert.equal(await dialog.locator("[data-preview-amount]").innerText(), "$130.00", "clearing the rate previews the current client price for the hour");
      return await dialog.locator("form").first().evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[name="state"][value="confirmed"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
    });
    assert.equal(cleared.action, "/time/time-3");
    assert.equal(cleared.fields.rate, "", "the cleared rate is submitted blank");
    assert.equal(cleared.fields.state, "confirmed");
    const clearedRoute = table.route(table.match(cleared.action)!, "POST")!;
    await clearedRoute.render({
      method: "POST",
      path: cleared.action,
      origin: "http://127.0.0.1:3000",
      form: cleared.fields,
      file: null,
    });
    const third = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-3")!;
    assert.equal(third.rateInherited, true, "the cleared override now inherits");
    assert.equal(third.amount, 130, "the cleared entry projects the inherited hour charge");
    assert.equal(third.rate, 130, "the projected rate is the client price");
    assert.notEqual(JSON.stringify((store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-2")), "");
  });

  it("opens a stopped timer draft by its canonical fragment and reveals only that editor", async () => {
    const { store, clock } = await twoClients();
    clock.set("2026-12-16T07:00:00.000Z");
    await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "build" });
    clock.set("2026-12-16T19:15:00.000Z");
    await store.stopTimer({ description: "Build the homepage layout" });
    const snapshot = store.snapshot();
    const ledger = renderTimeLedger({ snapshot, now: NOW, prefix: "ledger" });
    const page = renderPage("Time", ledger.body, { ...ledgerLayout(snapshot), renderHeading: ledger.renderHeading });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      assert.equal(await browser.locator("#time-1").isVisible(), false, "a stopped draft editor is hidden without its fragment");
      assert.equal(await browser.locator("#time-1").getAttribute("popover"), null, "the fragment presentation has no popover");
      assert.equal(await browser.locator("[data-fragment-close]").getAttribute("href"), "#drafts");
      await browser.locator("[data-draft-review='time-1']").click();
      await browser.waitForFunction(() => window.location.hash === "#time-1");
      assert.equal(await browser.locator("#time-1").isVisible(), true, "the matching editor is revealed");
      assert.equal(await browser.locator("[data-dialog][data-mode='review']:visible").count(), 1, "only the matching editor shows");
      assert.equal(await browser.locator("#time-1 .te-dialog").count(), 0);
      await browser.locator("[data-fragment-close]").click();
      await browser.waitForFunction(() => window.location.hash === "#drafts");
      assert.equal(await browser.locator("#time-1").isVisible(), false, "closing returns to the drafts list");
    });
  });

  it("renders locked entries with their invoice number and offers the temporary manual dialog", async () => {
    const { store } = await unbilledWeek();
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const locked = browser.locator("[data-day-entry='time-1']");
      assert.equal(await locked.getAttribute("data-locked"), "true");
      assert.match((await locked.textContent()) ?? "", /invoice DEMO-12/u, "the locked day row names its invoice");
      const target = await locked.getAttribute("popovertarget");
      await browser.locator("details[data-week-day='2026-12-14'] summary").click();
      await locked.click();
      const dialog = browser.locator(`#${target}`);
      assert.equal(await dialog.isVisible(), true);
      assert.match(await dialog.innerText(), /Entry locked on invoice/u);
      assert.equal(await dialog.locator("[data-invoice-number]").innerText(), "DEMO-12");
      assert.equal(await dialog.getByRole("button", { name: "Clear invoice" }).isVisible(), true);
      await browser.keyboard.press("Escape");
      const logTime = browser.locator("[data-ledger-log-time]");
      assert.equal(await logTime.getAttribute("href"), "/new/time-entry", "Log time is the dedicated page link");
      assert.match(await logTime.innerText(), /Log time/u);
      assert.equal(await browser.locator("[data-ledger-manual]").count(), 0, "the temporary manual dialog is gone");
    });
  });

  it("D1: keeps each historical confirmed charge through manual submission and a store restart", async () => {
    const dir = tempDir();
    const clock = () => NOW;
    const store = await openStore(dir, { now: clock });
    stores.push(store);
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    await store.createEngagement({ clientId: "client-1", name: "Survey" });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 80, roundingRule: "quarter_hour" });

    const table = timeRoutes(store, {});
    const matched = table.match("/new/time-entry");
    assert.notEqual(matched, null, "the manual entry path is registered");
    const route = table.route(matched!, "POST");
    assert.notEqual(route, undefined, "the manual entry path accepts POST");
    const submit = async (fields: Record<string, string>): Promise<void> => {
      const result = await route!.render({
        method: "POST",
        path: "/new/time-entry",
        origin: "http://127.0.0.1:3000",
        form: fields,
        file: null,
      });
      assert.equal("location" in result ? result.location : null, "/time", "a confirmed submission redirects to /time");
    };
    const idOf = (description: string): string =>
      (store.snapshot().timeEntries ?? []).find((entry) => entry.description === description)!.id;

    await submit({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: "60",
      kind: "prep", type: "billable", description: "Survey visit", rate: "", action: "confirm",
    });
    const surveyId = idOf("Survey visit");
    await submit({
      clientId: "client-1", engagementId: "engagement-2", date: "2026-12-15", minutes: "60",
      kind: "build", type: "billable", description: "Build visit", rate: "", action: "confirm",
    });
    const buildId = idOf("Build visit");
    await store.updateClient("client-1", { hourlyRate: 130 });
    await submit({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-16", minutes: "60",
      kind: "prep", type: "billable", description: "Survey follow-up", rate: "", action: "confirm",
    });
    const followUpId = idOf("Survey follow-up");

    const checkRows = async (snapshot: Snapshot): Promise<void> => {
      const page = rendered(snapshot);
      await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
        await openPage(browser, page);
        const survey = browser.locator(`[data-unbilled-entry='${surveyId}']`);
        const surveyText = await survey.innerText();
        assert.match(surveyText, /Survey visit/u, "the first Survey row keeps its description");
        assert.match(surveyText, /14 Dec · Prep · \$120\/h/u, "the first Survey row keeps its date, kind and rate");
        assert.match(surveyText, /1 h/u, "the first Survey row shows one hour");
        assert.equal(await browser.locator(`[data-unbilled-amount='${surveyId}']`).innerText(), "$120.00");
        assert.equal(await browser.locator(`[data-unbilled-amount='${buildId}']`).innerText(), "$80.00");
        assert.equal(await browser.locator(`[data-unbilled-amount='${followUpId}']`).innerText(), "$130.00");
      });
    };

    await checkRows(store.snapshot());
    await store.close();
    const reopened = await openStore(dir, { now: clock });
    stores.push(reopened);
    await checkRows(reopened.snapshot());
  });

  it("D2: shows grouped cents on an individual row and keeps a compact client subtotal", async () => {
    const { store } = await freshStore();
    await store.createClient({ name: "Cedar Works", hourlyRate: 200 });
    await store.createClient({ name: "Larch Labs", hourlyRate: 200 });
    await store.createEngagement({ clientId: "client-1", name: "Cents charge" });
    await store.createEngagement({ clientId: "client-2", name: "Grouped subtotal" });
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: 60, kind: "prep",
      type: "billable", description: "Cents charge work", state: "confirmed", source: "manual", rate: 1650.5,
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "build",
      type: "billable", description: "Grouped subtotal work", state: "confirmed", source: "manual", rate: 850,
    });
    const page = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      assert.equal(
        await browser.locator("[data-unbilled-amount='time-1']").innerText(),
        "$1,650.50",
        "an individual row groups its whole dollars and keeps both cents",
      );
      assert.equal(
        await browser.locator("[data-unbilled-client='client-2'] [data-client-amount]").innerText(),
        "$850",
        "the client subtotal keeps the compact ledgerDollars text",
      );
      assert.equal(await browser.locator("[data-total-amount]").innerText(), "$2,500.50", "the total keeps its exact cents");
    });
  });

  it("shows missing-description prompts, a rate-needed state and preserves a priced zero", async () => {
    const { store } = await twoClients();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-14", minutes: 60, kind: "prep",
      type: "billable", description: "", state: "draft", source: "assistant",
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "prep",
      type: "billable", description: "Zero-rate work", state: "confirmed", source: "manual", rate: 0,
    });
    await store.createTimeEntry({
      clientId: "client-2", engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "prep",
      type: "billable", description: "Unpriced work", state: "confirmed", source: "manual", rate: null,
    });
    const snapshot = store.snapshot();
    const page = rendered(snapshot);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, page);
      const draft = browser.locator("[data-draft-entry='time-1']");
      assert.match(await draft.innerText(), /Add a description/u, "a missing description asks for one");
      const zeroRow = browser.locator("[data-unbilled-entry='time-2']");
      assert.match(await zeroRow.innerText(), /\$0\/h/u, "a priced zero rate is shown as zero");
      assert.equal(await zeroRow.locator("[data-unbilled-amount]").innerText(), "$0.00", "a priced zero reads as a two-decimal zero amount");
      const unpricedRow = browser.locator("[data-unbilled-entry='time-3']");
      assert.equal(await unpricedRow.locator("[data-unbilled-amount]").innerText(), "Rate needed", "an unset rate reads Rate needed");
      assert.equal(await unpricedRow.locator("[data-unbilled-amount]").getAttribute("data-state"), "unpriced");
      assert.equal(await browser.locator("[data-total-hours]").innerText(), "2 h");
      assert.equal(await browser.locator("[data-total-amount]").innerText(), "Rate needed", "an affected total says Rate needed");
      assert.equal(await browser.locator("[data-unbilled-client='client-2'] [data-client-amount]").innerText(), "Rate needed");
    });
  });

  it("shows both empty messages and keeps escaping on every stored value", async () => {
    const { store } = await twoClients();
    const emptyPage = rendered(store.snapshot());
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openPage(browser, emptyPage);
      assert.equal(await browser.locator("[data-draft-count]").innerText(), "0");
      assert.match(await browser.locator("[data-drafts-empty]").innerText(), /No drafts to confirm/u);
      assert.match(await browser.locator("[data-unbilled-empty]").innerText(), /No confirmed unbilled billable entries/u);
      assert.equal(await browser.locator("[data-unbilled-total]").count(), 0, "no total band is drawn for an empty list");
      assert.equal(await browser.locator("[data-week-day]").count(), 7, "seven days including empty ones");
    });
    await store.createClient({ name: `<script>alert("x")</script>` });
    await store.createEngagement({ clientId: "client-3", name: "Hostile", hourlyRate: 50, roundingRule: "quarter_hour" });
    await store.createTimeEntry({
      clientId: "client-3", engagementId: "engagement-3", date: "2026-12-14", minutes: 60, kind: "prep",
      type: "billable", description: `"><img src=x onerror=alert(1)>`, state: "confirmed", source: "manual",
    });
    const hostile = rendered(store.snapshot()).html;
    assert.equal(hostile.includes("<script>alert"), false, "no raw script tag appears");
    assert.equal(hostile.includes("<img src=x"), false, "no raw image tag appears");
    assert.ok(hostile.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"), "the client name is escaped once");
    assert.ok(hostile.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"), "the description is escaped once");
  });

  it("renders the heading actions beside the shell's one h1, keeps Log time readable on hover and opens /new/time-entry", async () => {
    const { store, clock } = await unbilledWeek();
    // A paused session opens no idle prompt over the heading while its controls
    // are exercised.
    await store.pauseTimer();
    clock.set("2026-12-18T09:00:00.000Z");
    const snapshot = store.snapshot();
    const ledger = renderTimeLedger({ snapshot, now: NOW, prefix: "ledger" });
    assert.equal(ledger.editor, true, "the layout opts into the shared editor script");
    const routes: Routes = registerRoutes(store, { now: () => clock.now() });
    const server = await startServer({ store, port: 0, routes, now: () => clock.now() });
    servers.push(server);
    for (const viewport of LAYOUT_VIEWPORTS) {
      const where = `${viewport.width}px ${viewport.theme}`;
      await withServedTimePage(server, viewport, new Date(Date.UTC(2026, 11, 18, 10, 0)), async (page) => {
        assert.equal(
          await page.getByRole("heading", { level: 1 }).count(),
          1,
          `${where}: the shell supplies one h1`,
        );
        assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Time", `${where}: the heading reads Time`);
        const actions = page.locator("[data-ledger-actions]");
        assert.equal(await actions.locator("button").count(), 2, `${where}: Settings and Start timer stay heading buttons`);
        assert.deepEqual(await actions.locator("button").allInnerTexts(), ["Settings", "Start timer"]);
        const logTime = actions.locator("[data-ledger-log-time]");
        assert.equal(await logTime.getAttribute("href"), "/new/time-entry", `${where}: Log time is a link to the dedicated page`);
        assert.equal(await logTime.innerText(), "Log time", `${where}: the link is labelled Log time`);
        const startTrigger = page.locator("[data-start-timer-trigger]");
        const startDialog = await startTrigger.getAttribute("popovertarget");
        assert.ok(startDialog !== null, `${where}: Start timer names its dialog`);
        await startTrigger.click();
        assert.equal(await page.locator(`#${startDialog}`).isVisible(), true, `${where}: Start timer opens its dialog`);
        await page.keyboard.press("Escape");
        assert.equal(await page.locator(`#${startDialog}`).isVisible(), false, `${where}: Escape closes the dialog`);
        const settingsTrigger = page.locator("[data-time-settings-trigger]");
        const settingsDialog = await settingsTrigger.getAttribute("popovertarget");
        assert.ok(settingsDialog !== null, `${where}: Settings names its dialog`);
        await settingsTrigger.click();
        assert.equal(await page.locator(`#${settingsDialog}`).isVisible(), true, `${where}: Settings opens its dialog`);
        await page.keyboard.press("Escape");
        assert.equal(await page.locator(`#${settingsDialog}`).isVisible(), false, `${where}: Escape closes the settings dialog`);
        // Keyboard focus reaches the link visibly.
        const focused = await focusedStyle(
          page,
          logTime,
          ["outline-color", "outline-style", "outline-width"],
          `${where}: the Log time link`,
        );
        assert.ok(isPaintedColor(focused["outline-color"]!), `${where}: the focus outline is painted (${focused["outline-color"]})`);
        assert.notEqual(focused["outline-style"], "none", `${where}: the focus outline is drawn`);
        // Hovering the real anchor leaves its visible label readable.
        await logTime.hover();
        const ink = await readHoveredInk(logTime);
        assert.ok(isPaintedColor(ink.background), `${where}: a painted background sits behind the label (${ink.background})`);
        assert.ok(isPaintedColor(ink.foreground), `${where}: the label's foreground is opaque (${ink.foreground})`);
        const ratio = computedContrast(ink.foreground, ink.background);
        assert.ok(
          ratio >= 4.5,
          `${where}: the hovered Log time label reaches 4.5:1 (got ${ratio.toFixed(2)}:1 from ${ink.foreground} on ${ink.background})`,
        );
        // Activating the link performs the real GET to the dedicated page.
        const [request] = await Promise.all([
          page.waitForRequest((candidate) => new URL(candidate.url()).pathname === "/new/time-entry"),
          logTime.click(),
        ]);
        assert.equal(request.method(), "GET", `${where}: Log time issues a GET`);
        await page.waitForLoadState("load");
        assert.equal(new URL(page.url()).pathname, "/new/time-entry", `${where}: the destination is /new/time-entry`);
        assert.equal(
          await page.getByRole("heading", { level: 1 }).innerText(),
          "Log time",
          `${where}: the destination carries the Log time heading`,
        );
      });
    }
  });
});
