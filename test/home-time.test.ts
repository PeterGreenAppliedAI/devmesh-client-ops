/**
 * Registered-server tests for the Home weekly summary: the same confirmed
 * week Time shows, composed between the attention tiles and the agenda,
 * read through the weekly panel's own hooks at the controlled December
 * clock, plus its shortcuts' real destinations.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import {
  browserStyles,
  computedContrast,
  computedStyle,
  isPaintedColor,
  renderedBox,
  sameComputedColor,
  type BrowserFixture,
  type BrowserPage,
} from "./browser-styles.ts";

const browserFixture: BrowserFixture = browserStyles();

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "home-time-"));
  roots.push(dir);
  return dir;
}

interface Clock {
  readonly now: () => Date;
}

async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const routes: Routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

function get(base: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "GET", path, headers: { host: url.host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** The visible text of the element carrying one hook. */
function valueOf(body: string, hook: string): string {
  const at = body.indexOf(hook);
  assert.ok(at >= 0, `the page carries ${hook}`);
  const rest = body.slice(at);
  const text = rest.slice(rest.indexOf(">") + 1, rest.indexOf("</"));
  return text.replace(/<[^>]*>/gu, "").replace(/&amp;/gu, "&").trim();
}

async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ weekly_target_hours: 25 });
  const day = "2026-12-18";
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 90, kind: "build", type: "billable",
    state: "confirmed", source: "manual", description: "Workshop preparation",
  });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 30, kind: "research", type: "learning",
    state: "confirmed", source: "manual", description: "Reading",
  });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 60, kind: "research",
    state: "draft", source: "manual", description: "Research",
  });
  await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Draft the quarterly plan", dueDate: "2026-12-16" });
}

/** The D2 fractional week: 6, 15, 238, 242 and 480 confirmed minutes at rounding none. */
async function fractionalSeed(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "none" });
  await store.updateTimeSettings({ weekly_target_hours: 25 });
  for (let index = 0; index < 5; index += 1) {
    const date = WEEK_DATES[index]!;
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date, minutes: D2_MINUTES[index]!,
      kind: "prep", type: "billable", state: "confirmed", source: "manual", description: `Fractional work on ${date}`,
    });
  }
}

/** The D1 sample week: 4.5, 5, 3.5, 5.5 and 1.5 h plus two drafts and a 25 h target. */
async function sampleSeed(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ weekly_target_hours: 25 });
  const days = [
    ["2026-12-14", 270, "billable"],
    ["2026-12-15", 300, "billable"],
    ["2026-12-16", 210, "learning"],
    ["2026-12-17", 330, "billable"],
    ["2026-12-18", 90, "billable"],
  ] as const;
  for (const [date, minutes, type] of days) {
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date, minutes, kind: "prep", type,
      state: "confirmed", source: "manual", description: `Work on ${date}`,
    });
  }
  for (const date of ["2026-12-17", "2026-12-16"]) {
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date, minutes: 30, kind: "prep", type: "billable",
      state: "draft", source: "manual", description: `Draft on ${date}`,
    });
  }
  await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Draft the quarterly plan", dueDate: "2026-12-16" });
}

const FRIDAY = new Date(2026, 11, 18, 10, 0);
const SAMPLE_HOURS = [4.5, 5, 3.5, 5.5, 1.5, 0, 0];
const WEEK_DATES = [
  "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20",
];
const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
/** The D2 fractional week: 6, 15, 238, 242 and 480 confirmed minutes, rounded to none. */
const D2_MINUTES = [6, 15, 238, 242, 480, 0, 0] as const;
const D2_HOURS = D2_MINUTES.map((minutes) => minutes / 60);
const D2_VALUES = ["0.1", "0.25", "3.97", "4.03", "8", "0", "0"] as const;
const VIEWPORTS = [
  { width: 1366, theme: "light" },
  { width: 390, theme: "dark" },
] as const;
const ROUTES = [
  { path: "/", mode: "home" },
  { path: "/time", mode: "time" },
] as const;

function derivedShares(hours: readonly number[]): readonly number[] {
  const largest = Math.max(...hours);
  return hours.map((value) => (largest <= 0 ? 0 : Math.round((100 * value) / largest)));
}

interface DayReading {
  readonly date: string;
  readonly value: string;
  readonly weekday: string;
  readonly current: boolean;
  readonly zero: boolean;
  readonly share: number;
  readonly plotHeight: number;
  readonly plotWidth: number;
  readonly plotTop: number;
  readonly plotBottom: number;
  readonly barTop: number;
  readonly barBottom: number;
  readonly barHeight: number;
  readonly barWidth: number;
  readonly barColour: string;
  readonly valueBottom: number;
  readonly labelTop: number;
  readonly dayTop: number;
  readonly dayBottom: number;
  readonly dayHeight: number;
  readonly hoursTop: number;
  readonly hoursHeight: number;
  readonly labelBottom: number;
  readonly labelHeight: number;
  readonly rowGap: number;
}

/**
 * The drawing space of one day column, derived independently from the browser's
 * fractional rectangles: the column's own height less both label heights and
 * both gaps that separate them from the plotting area.
 */
function availableHeightOf(day: DayReading): number {
  return day.dayHeight - day.hoursHeight - day.labelHeight - 2 * day.rowGap;
}

/** Read one registered weekly panel's surface, seven days and meter fill. */
async function readPanel(
  page: BrowserPage,
  mode: string,
): Promise<{ readonly surface: string; readonly days: readonly DayReading[]; readonly fill: number; readonly track: number }> {
  const panel = page.locator(`[data-week-panel="${mode}"]`);
  const surface = (await computedStyle(panel, ["background-color"]))["background-color"] ?? "";
  const days = await panel.locator("[data-day]").evaluateAll((nodes) =>
    nodes.map((node) => {
      const day = node as HTMLElement;
      const plot = day.querySelector<HTMLElement>("[data-day-plot]");
      const bar = day.querySelector<HTMLElement>("[data-day-bar]");
      const hours = day.querySelector<HTMLElement>("[data-day-hours]");
      const label = day.querySelector("time");
      const plotBox = plot?.getBoundingClientRect();
      const barBox = bar?.getBoundingClientRect();
      const dayBox = day.getBoundingClientRect();
      const hoursBox = hours?.getBoundingClientRect();
      const labelBox = label?.getBoundingClientRect();
      const dayStyle = getComputedStyle(day);
      const rowGap = Number.parseFloat(dayStyle.rowGap) || Number.parseFloat(dayStyle.gap) || 0;
      return {
        date: day.getAttribute("data-day") ?? "",
        value: hours?.textContent ?? "",
        weekday: label?.textContent ?? "",
        current: day.getAttribute("aria-current") === "date",
        zero: day.getAttribute("data-zero") === "true",
        share: Number(bar?.getAttribute("data-day-share") ?? "NaN"),
        plotHeight: plotBox?.height ?? 0,
        plotWidth: plotBox?.width ?? 0,
        plotTop: plotBox?.top ?? 0,
        plotBottom: plotBox?.bottom ?? 0,
        barTop: barBox?.top ?? 0,
        barBottom: barBox?.bottom ?? 0,
        barHeight: barBox?.height ?? 0,
        barWidth: barBox?.width ?? 0,
        barColour: bar === null ? "" : getComputedStyle(bar).backgroundColor,
        valueBottom: hoursBox?.bottom ?? 0,
        labelTop: labelBox?.top ?? 0,
        dayTop: dayBox.top,
        dayBottom: dayBox.bottom,
        dayHeight: dayBox.height,
        hoursTop: hoursBox?.top ?? 0,
        hoursHeight: hoursBox?.height ?? 0,
        labelBottom: labelBox?.bottom ?? 0,
        labelHeight: labelBox?.height ?? 0,
        rowGap,
      };
    }),
  );
  const meter = await panel.locator("[data-week-meter-fill]").evaluate((node) => ({
    fill: (node as HTMLElement).offsetWidth,
    track: (node.parentElement as HTMLElement).offsetWidth,
  }));
  return { surface, days, fill: meter.fill, track: meter.track };
}

/**
 * Check one registered panel's proportional scale, shared baseline and empty
 * treatment against hours derived independently from the record.
 */
function assertPanelGeometry(
  reading: { readonly surface: string; readonly days: readonly DayReading[] },
  hours: readonly number[],
  where: string,
): void {
  const { surface, days } = reading;
  assert.equal(days.length, 7, `${where}: seven day columns`);
  assert.deepEqual(days.map((day) => day.date), WEEK_DATES, `${where}: ordered Mon\u2013Sun dates`);
  assert.deepEqual(days.map((day) => day.zero), hours.map((value) => value <= 0), `${where}: zero days are marked as such`);
  assert.deepEqual(days.map((day) => day.share), derivedShares(hours), `${where}: shares follow the recorded hours`);
  const positive = days.filter((day) => !day.zero);
  const empty = days.filter((day) => day.zero);
  const baseline = (positive[0] ?? empty[0] ?? days[0])!.barBottom;
  assert.ok(days.every((day) => Math.abs(day.barBottom - baseline) <= 1), `${where}: bars end on one baseline`);
  if (positive.length > 0) {
    const plotting = Math.max(...positive.map((day) => day.plotHeight));
    assert.ok(plotting > 8, `${where}: the plotting area is meaningful (${plotting}px)`);
    for (const day of positive) {
      const expected = Math.max(2, (plotting * day.share) / 100);
      assert.ok(
        Math.abs(day.barHeight - expected) <= 2,
        `${where} ${day.date}: a ${day.share}% bar is ${day.barHeight}px against ${plotting}px (expected ${expected.toFixed(1)}px)`,
      );
      assert.ok(day.plotWidth > 0, `${where} ${day.date}: the drawing area has width`);
      assert.ok(day.plotTop >= day.valueBottom - 0.5, `${where} ${day.date}: the plot clears the value above it`);
      assert.ok(day.plotBottom <= day.labelTop + 0.5, `${where} ${day.date}: the plot ends above the weekday label`);
    }
    const order = [3, 1, 0, 2, 4];
    for (let index = 1; index < order.length; index += 1) {
      const taller = positive.find((day) => day.date === WEEK_DATES[order[index - 1]!]);
      const shorter = positive.find((day) => day.date === WEEK_DATES[order[index]!]);
      assert.ok(
        taller !== undefined && shorter !== undefined && taller.barHeight > shorter.barHeight,
        `${where}: ${WEEK_DATES[order[index - 1]!]} is taller than ${WEEK_DATES[order[index]!]}`,
      );
    }
  } else {
    assert.ok(empty.every((day) => day.plotHeight === 2), `${where}: every empty plot collapses to 2 px`);
  }
  for (const day of empty) {
    assert.equal(day.value, "0", `${where} ${day.date}: an empty day shows a numeric zero`);
    assert.equal(day.barHeight, 2, `${where} ${day.date}: the empty mark is 2 px tall`);
    assert.ok(day.barWidth > 0, `${where} ${day.date}: the empty mark has width`);
    assert.ok(isPaintedColor(day.barColour), `${where} ${day.date}: the empty mark is painted`);
    const gap = day.barTop - day.valueBottom;
    assert.ok(gap >= -0.5 && gap <= 6, `${where} ${day.date}: the zero label sits 0\u20136 px above its mark (gap ${gap}px)`);
  }
  if (empty.length > 0) {
    const firstEmpty = empty[0]!;
    assert.ok(empty.every((day) => sameComputedColor(day.barColour, firstEmpty.barColour)), `${where}: empty marks share one colour`);
    if (positive.length > 0) {
      const monday = positive[0]!;
      assert.ok(
        computedContrast(firstEmpty.barColour, surface) < computedContrast(monday.barColour, surface),
        `${where}: empty marks read quieter against the panel than Monday's bar`,
      );
    }
  }
}

/** The weekly panel's own shortcuts, so the rail and menus cannot satisfy a check. */
function weeklyLinks(body: string): readonly (readonly [string, string])[] {
  return [...body.matchAll(/href="([^"]+)"[^>]*data-week-link="([^"]+)"/gu)].map((m) => [m[2]!, m[1]!] as const);
}

/** One rectangle as the browser laid it out, in CSS pixels. */
interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** One weekly panel's header: its content edges, heading group and qualifier or actions. */
interface PanelHeader {
  readonly contentLeft: number;
  readonly contentRight: number;
  readonly panelTop: number;
  readonly heading: Box;
  readonly headingBox: Box;
  readonly range: Box;
  readonly qualifier: Box | null;
  readonly actions: Box | null;
}

/**
 * The expected rectangle helper for callers that already hold a locator.
 * Layout checks read visible text and rendered controls, never class names.
 */
async function headerOf(page: BrowserPage, mode: string): Promise<PanelHeader> {
  return await page.locator(`[data-week-panel="${mode}"]`).evaluate((panel) => {
    const text = (element: Element | null) => {
      if (element === null) return null;
      const range = document.createRange();
      range.selectNodeContents(element);
      const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
      if (rects.length === 0) return null;
      const left = Math.min(...rects.map((rect) => rect.left));
      const right = Math.max(...rects.map((rect) => rect.right));
      const top = Math.min(...rects.map((rect) => rect.top));
      const bottom = Math.max(...rects.map((rect) => rect.bottom));
      return { left, right, top, bottom, width: right - left, height: bottom - top };
    };
    const box = (element: Element | null) => {
      if (element === null) return null;
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const heading = panel.querySelector("h2");
    const header = heading?.parentElement ?? panel;
    const headingBox = box(heading)!;
    const headerBox = header.getBoundingClientRect();
    const style = getComputedStyle(header);
    return {
      contentLeft: headerBox.left + Number.parseFloat(style.paddingLeft || "0"),
      contentRight: headerBox.right - Number.parseFloat(style.paddingRight || "0"),
      panelTop: panel.getBoundingClientRect().top,
      heading: text(heading?.querySelector("span") ?? heading) ?? box(heading)!,
      headingBox,
      range: text(panel.querySelector("[data-week-range]")) ?? box(panel.querySelector("[data-week-range]"))!,
      qualifier: box(panel.querySelector("[data-week-confirmed]")),
      actions: box(panel.querySelector("[data-week-actions]")),
    };
  });
}

/** The full visible phrase carrying billable hours, including the word after the figure. */
async function billablePhrase(page: BrowserPage, mode: string): Promise<Box> {
  const box = await page.locator(`[data-week-panel="${mode}"]`).evaluate((panel) => {
    const figure = panel.querySelector("[data-week-billable]");
    if (figure === null) throw new Error("the weekly panel draws a billable figure");
    const host = figure.parentElement ?? figure;
    const range = document.createRange();
    range.selectNodeContents(host);
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    const left = Math.min(...rects.map((rect) => rect.left));
    const right = Math.max(...rects.map((rect) => rect.right));
    const top = Math.min(...rects.map((rect) => rect.top));
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    return { left, right, top, bottom, width: right - left, height: bottom - top };
  });
  return box;
}

/** Measure one visible text hook's own line boxes in a weekly panel. */
async function figureOf(page: BrowserPage, mode: string, hook: string): Promise<Box> {
  const box = await page.locator(`[data-week-panel="${mode}"] [${hook}]`).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    const left = Math.min(...rects.map((rect) => rect.left));
    const right = Math.max(...rects.map((rect) => rect.right));
    const top = Math.min(...rects.map((rect) => rect.top));
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    return { left, right, top, bottom, width: right - left, height: bottom - top };
  });
  return box;
}

/** The rendered box of one hook inside a weekly panel. */
async function groupBox(page: BrowserPage, mode: string, selector: string): Promise<Box> {
  const box = await page.locator(`[data-week-panel="${mode}"] ${selector}`).first().boundingBox();
  assert.ok(box !== null, `${mode}: ${selector} is rendered`);
  return { left: box!.x, top: box!.y, right: box!.x + box!.width, bottom: box!.y + box!.height, width: box!.width, height: box!.height };
}

/** The bounds enclosing the three review shortcuts of one weekly panel. */
async function reviewGroup(page: BrowserPage, mode: string): Promise<Box> {
  const boxes = await page.locator(`[data-week-panel="${mode}"] [data-week-link]`).evaluateAll((nodes) =>
    nodes
      .filter((node) => ["drafts", "unbilled", "invoice-preview"].includes(node.getAttribute("data-week-link") ?? ""))
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      }),
  );
  assert.equal(boxes.length, 3, `${mode}: the three review shortcuts are drawn`);
  return {
    left: Math.min(...boxes.map((box) => box.left)),
    right: Math.max(...boxes.map((box) => box.right)),
    top: Math.min(...boxes.map((box) => box.top)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
    width: Math.max(...boxes.map((box) => box.right)) - Math.min(...boxes.map((box) => box.left)),
    height: Math.max(...boxes.map((box) => box.bottom)) - Math.min(...boxes.map((box) => box.top)),
  };
}

/** The bounds enclosing the seven ordered daily values and their chart. */
async function chartGroup(page: BrowserPage, mode: string): Promise<Box> {
  const boxes = await page.locator(`[data-week-panel="${mode}"] [data-day]`).evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }),
  );
  assert.equal(boxes.length, 7, `${mode}: seven day columns are drawn`);
  return {
    left: Math.min(...boxes.map((box) => box.left)),
    right: Math.max(...boxes.map((box) => box.right)),
    top: Math.min(...boxes.map((box) => box.top)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
    width: Math.max(...boxes.map((box) => box.right)) - Math.min(...boxes.map((box) => box.left)),
    height: Math.max(...boxes.map((box) => box.bottom)) - Math.min(...boxes.map((box) => box.top)),
  };
}

/** The bounds enclosing the figures and meter of one weekly panel's summary. */
async function figuresGroup(page: BrowserPage, mode: string): Promise<Box> {
  const boxes = await page.locator(`[data-week-panel="${mode}"]`).evaluate((panel) => {
    const collect: { left: number; right: number; top: number; bottom: number }[] = [];
    const textOf = (element: Element | null): void => {
      if (element === null) return;
      const range = document.createRange();
      range.selectNodeContents(element);
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width > 0 && rect.height > 0) collect.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
      }
    };
    const boxOf = (element: Element | null): void => {
      if (element === null) return;
      const rect = element.getBoundingClientRect();
      collect.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    };
    textOf(panel.querySelector("[data-week-total]"));
    textOf(panel.querySelector("[data-week-target]"));
    const billable = panel.querySelector("[data-week-billable]");
    textOf(billable?.parentElement ?? billable ?? null);
    boxOf(panel.querySelector('[role="meter"]'));
    return collect;
  });
  assert.ok(boxes.length >= 4, `${mode}: the figures and meter are drawn`);
  return {
    left: Math.min(...boxes.map((box) => box.left)),
    right: Math.max(...boxes.map((box) => box.right)),
    top: Math.min(...boxes.map((box) => box.top)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
    width: Math.max(...boxes.map((box) => box.right)) - Math.min(...boxes.map((box) => box.left)),
    height: Math.max(...boxes.map((box) => box.bottom)) - Math.min(...boxes.map((box) => box.top)),
  };
}

describe("registered Home weekly summary", () => {
  it("shows the same confirmed week as Time, with its real shortcuts", async () => {
    const clock = { now: () => new Date(Date.UTC(2026, 11, 18, 9, 0)) };
    const { store, base } = await startApp(clock);
    await seed(store);

    const home = await get(base, "/");
    assert.equal(home.status, 200);
    assert.match(home.body, /data-week-panel="home"/, "Home draws the Home variant of the weekly panel");
    assert.equal(valueOf(home.body, "data-week-range"), "14\u201320 Dec", "the reference week's range");
    assert.equal(valueOf(home.body, "data-week-total"), "2 h", "the confirmed total");
    assert.equal(valueOf(home.body, "data-week-target"), "of 25 h target", "the configured target");
    assert.equal(valueOf(home.body, "data-week-billable"), "1.5 h", "the billable hours");
    assert.equal(valueOf(home.body, "data-week-drafts"), "1", "one draft to confirm");
    assert.equal(valueOf(home.body, "data-week-unbilled"), "1.5 h", "the unbilled confirmed hours");
    assert.match(home.body, /<div[^>]*data-week-percent="8"[^>]*role="meter"|<div[^>]*role="meter"[^>]*data-week-percent="8"/u);
    const days = [...home.body.matchAll(/data-day="([0-9-]+)"/gu)].map((m) => m[1]);
    assert.deepEqual(days, [
      "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20",
    ], "seven ordered days of the reference week");

    assert.deepEqual(weeklyLinks(home.body), [
      ["log-time", "/new/time-entry"],
      ["open-time", "/time"],
      ["drafts", "/time#drafts"],
      ["unbilled", "/time#unbilled"],
      ["invoice-preview", "/time/invoice-memo"],
    ], "the weekly shortcuts keep their real destinations");
    assert.match(home.body, /href="\/kanban"/u, "Open board still opens /kanban");

    const atTiles = home.body.indexOf('class="stats"');
    const atWeek = home.body.indexOf('data-week-panel="home"');
    const atGrid = home.body.indexOf('class="home-grid');
    assert.ok(atTiles >= 0 && atWeek > atTiles && atGrid > atWeek, "the weekly panel lies between tiles and grid");

    const time = await get(base, "/time");
    assert.equal(time.status, 200);
    assert.match(time.body, /data-week-panel="time"/);
    assert.equal(valueOf(time.body, "data-week-total"), "2 h", "Time shows the same total");
    assert.equal(valueOf(time.body, "data-week-billable"), "1.5 h", "Time shows the same billable hours");

    await store.updateTimeSettings({ ...store.snapshot().settings!, weekly_target_hours: 30 });
    const reloaded = await get(base, "/");
    assert.equal(valueOf(reloaded.body, "data-week-target"), "of 30 h target", "Home shows the changed target on reload");
  });

  it("shows zero hours and the configured target for an empty week, and stays read-only", async () => {
    const clock = { now: () => new Date(Date.UTC(2026, 11, 18, 9, 0)) };
    const { store, base } = await startApp(clock);
    await store.updateTimeSettings({ weekly_target_hours: 25 });
    const first = await get(base, "/");
    assert.equal(first.status, 200);
    assert.match(first.body, /data-week-panel="home"/, "an empty workspace still shows the weekly panel");
    assert.equal(valueOf(first.body, "data-week-total"), "0 h", "an empty week shows zero hours");
    assert.equal(valueOf(first.body, "data-week-target"), "of 25 h target", "with the configured target");
    assert.equal(valueOf(first.body, "data-week-drafts"), "0");
    assert.equal(valueOf(first.body, "data-week-unbilled"), "0 h");
    const state = JSON.stringify(store.snapshot());
    const second = await get(base, "/");
    assert.equal(JSON.stringify(store.snapshot()), state, "a Home GET leaves the stored state unchanged");
    const third = await get(base, "/time");
    assert.equal(JSON.stringify(store.snapshot()), state, "a Time GET leaves the stored state unchanged");
    assert.equal(third.status, 200);
    assert.match(second.body, /data-week-today="2026-12-18"/u, "the reference day is the injected local calendar day");
  });

  it("D1/D2: both registered panels render the sample week and an empty week proportionally at 1366 and 390 px in both themes", async () => {
    for (const route of ROUTES) {
      for (const viewport of VIEWPORTS) {
        const where = `${route.path} ${viewport.width}px ${viewport.theme}`;
        const emptyClock = { now: () => FRIDAY };
        const empty = await startApp(emptyClock);
        await empty.store.updateTimeSettings({ weekly_target_hours: 25 });
        await browserFixture.withPage({ origin: empty.base, path: route.path }, viewport, async (page) => {
          const panel = page.locator(`[data-week-panel="${route.mode}"]`);
          assert.equal(await panel.isVisible(), true, `${where}: the weekly panel is drawn`);
          assert.equal(await panel.locator("[data-week-total]").innerText(), "0 h", `${where}: an empty week reads 0 h`);
          assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", `${where}: the target is 25 h`);
          assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).getAttribute("aria-valuenow"), "0", `${where}: a zero meter`);
          const reading = await readPanel(page, route.mode);
          assert.equal(reading.fill, 0, `${where}: the meter track holds no fill`);
          assertPanelGeometry(reading, [0, 0, 0, 0, 0, 0, 0], where);
          assert.ok(reading.days.every((day) => day.value === "0"), `${where}: seven numeric zeroes`);
          assert.equal(await panel.locator('[data-day="2026-12-18"]').getAttribute("aria-current"), "date", `${where}: Friday stays current`);

          // Compare the empty marks against the sample weekend in the same theme.
          const sample = await startApp(emptyClock);
          await sampleSeed(sample.store);
          await browserFixture.withPage({ origin: sample.base, path: route.path }, viewport, async (samplePage) => {
            const sampleReading = await readPanel(samplePage, route.mode);
            assertPanelGeometry(sampleReading, SAMPLE_HOURS, `${where} sample`);
            const weekend = sampleReading.days.filter((day) => day.zero);
            assert.equal(weekend.length, 2, `${where}: the sample weekend is empty`);
            assert.ok(
              weekend.every((day) => sameComputedColor(day.barColour, reading.days[0]!.barColour)),
              `${where}: the empty marks keep the sample weekend's subdued colour`,
            );
            assert.ok(
              sameComputedColor(reading.days[4]!.barColour, reading.days[0]!.barColour),
              `${where}: the empty current Friday shares that subdued treatment`,
            );
            assert.ok(
              computedContrast(reading.days[0]!.barColour, reading.surface) <
                computedContrast(sampleReading.days[0]!.barColour, sampleReading.surface),
              `${where}: the empty marks read quieter than Monday's bar`,
            );
          });
        });
      }
    }
  });

  it("D1: Home's sample week scales every day against the drawing space left after its labels and gaps", async () => {
    const clock = { now: () => FRIDAY };
    const { store, base } = await startApp(clock);
    await sampleSeed(store);
    await browserFixture.withPage({ origin: base, path: "/" }, { width: 1366, theme: "light" }, async (page) => {
      const panel = page.locator('[data-week-panel="home"]');
      assert.equal(await panel.isVisible(), true, "the Home weekly panel is drawn");
      const reading = await readPanel(page, "home");
      const { days } = reading;
      assert.equal(days.length, 7, "seven day columns");
      assert.deepEqual(days.map((day) => day.date), WEEK_DATES, "ordered Mon\u2013Sun dates");
      assert.deepEqual(days.map((day) => day.value), ["4.5", "5", "3.5", "5.5", "1.5", "0", "0"], "the seven visible daily values");
      assert.deepEqual(days.map((day) => day.weekday), WEEKDAY_NAMES, "the weekday labels keep their Monday-first order");
      assert.deepEqual(days.map((day) => day.current), WEEK_DATES.map((date) => date === "2026-12-18"), "only Friday is current");

      // All seven day columns share one row, one baseline and one height.
      const first = days[0]!;
      assert.ok(days.every((day) => Math.abs(day.dayTop - first.dayTop) <= 1), "the seven days share one top edge");
      assert.ok(days.every((day) => Math.abs(day.dayHeight - first.dayHeight) <= 1), "the seven days share one column height");
      const baseline = first.barBottom;
      assert.ok(
        days.every((day) => Math.abs(day.barBottom - baseline) <= 0.5),
        `every bar and zero mark ends on one baseline (${days.map((day) => day.barBottom.toFixed(1)).join(", ")})`,
      );

      // The labels stay separate from the bars and fully visible.
      for (const day of days) {
        assert.ok(day.hoursHeight > 0, `${day.date}: the hour label has height`);
        assert.ok(day.labelHeight > 0, `${day.date}: the weekday label has height`);
        assert.ok(day.barTop >= day.valueBottom - 0.5, `${day.date}: the bar clears the hour label above it`);
        assert.ok(day.barBottom <= day.labelTop + 0.5, `${day.date}: the bar ends above its weekday label`);
        assert.ok(day.dayBottom >= day.labelBottom - 0.5, `${day.date}: the weekday label stays inside its column`);
      }

      // Thursday fills the drawing space independently derived from its column.
      const thursday = days[3]!;
      const available = availableHeightOf(thursday);
      assert.ok(available > 8, `the drawing space is meaningful (${available.toFixed(2)}px)`);
      assert.ok(
        Math.abs(thursday.barHeight - available) <= 0.5,
        `Thursday fills the drawing space (${thursday.barHeight.toFixed(2)}px against ${available.toFixed(2)}px)`,
      );
      const largest = Math.max(...SAMPLE_HOURS);
      for (let index = 0; index < 5; index += 1) {
        const day = days[index]!;
        const expected = (available * SAMPLE_HOURS[index]!) / largest;
        assert.ok(
          Math.abs(day.barHeight - expected) <= 0.5,
          `${day.date}: a ${SAMPLE_HOURS[index]} h bar is ${day.barHeight.toFixed(2)}px against ${available.toFixed(2)}px available (expected ${expected.toFixed(2)}px)`,
        );
      }
      const order = [3, 1, 0, 2, 4];
      for (let index = 1; index < order.length; index += 1) {
        const taller = days[order[index - 1]!]!;
        const shorter = days[order[index]!]!;
        assert.ok(
          taller.barHeight > shorter.barHeight,
          `${taller.date} (${taller.barHeight.toFixed(2)}px) is taller than ${shorter.date} (${shorter.barHeight.toFixed(2)}px)`,
        );
      }

      // The weekend shows two matching subdued 2 px zero marks.
      const weekend = days.slice(5);
      assert.ok(weekend.every((day) => day.zero), "the weekend is marked empty");
      assert.ok(weekend.every((day) => Math.abs(day.barHeight - 2) <= 0.1), "the weekend marks are 2 px tall");
      assert.ok(sameComputedColor(weekend[0]!.barColour, weekend[1]!.barColour), "the two weekend marks match");
      for (const day of weekend) {
        assert.ok(isPaintedColor(day.barColour), `${day.date}: the zero mark is painted`);
        assert.ok(
          computedContrast(day.barColour, reading.surface) < computedContrast(days[0]!.barColour, reading.surface),
          `${day.date}: the zero mark reads quieter than Monday's bar`,
        );
      }
    });
  });

  it("D2: at 390 px dark Time keeps its own rounded bars while the fractional week reads its new values", async () => {
    const clock = { now: () => FRIDAY };
    const { store, base } = await startApp(clock);
    await fractionalSeed(store);
    await browserFixture.withPage({ origin: base, path: "/time" }, { width: 390, theme: "dark" }, async (page) => {
      const panel = page.locator('[data-week-panel="time"]');
      assert.equal(await panel.isVisible(), true, "the Time weekly panel is drawn");
      assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, "Time labels Confirmed hours");
      const actionsBox = await renderedBox(page.locator("[data-ledger-actions]"), "the heading actions");
      const panelBox = await renderedBox(panel, "the weekly panel");
      const ledgerBox = await renderedBox(page.locator("[data-ledger]"), "the ledger");
      assert.ok(actionsBox.bottom <= panelBox.top + 1, "the weekly panel follows the heading actions");
      assert.ok(panelBox.bottom <= ledgerBox.top + 1, "the weekly panel precedes the ledger");
      const figures = await figuresGroup(page, "time");
      const chart = await chartGroup(page, "time");
      const shortcuts = await reviewGroup(page, "time");
      assert.ok(figures.bottom <= chart.top + 1, "the figures and meter sit above the seven-day row");
      assert.ok(chart.bottom <= shortcuts.top + 1, "the three shortcuts sit below the chart");
      assert.deepEqual(
        await panel.locator("[data-week-link]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-week-link"))),
        ["drafts", "unbilled", "invoice-preview"],
        "Time keeps its three shortcuts and no Home actions",
      );

      const reading = await readPanel(page, "time");
      const { days } = reading;
      assert.equal(days.length, 7, "seven day columns");
      assert.deepEqual(days.map((day) => day.date), WEEK_DATES, "ordered Mon\u2013Sun dates");
      assert.deepEqual(days.map((day) => day.value), [...D2_VALUES], "the seven visible daily values");
      assert.deepEqual(days.map((day) => day.weekday), WEEKDAY_NAMES, "the weekday labels keep their Monday-first order");
      assert.deepEqual(days.map((day) => day.current), WEEK_DATES.map((date) => date === "2026-12-18"), "only Friday is current");
      assert.deepEqual(days.map((day) => day.share), derivedShares(D2_HOURS), "Time keeps the rounded shares it drew before");

      const baseline = days[0]!.barBottom;
      assert.ok(
        days.every((day) => Math.abs(day.barBottom - baseline) <= 0.5),
        "every Time bar and zero mark ends on one baseline",
      );
      const plotting = Math.max(...days.filter((day) => !day.zero).map((day) => day.plotHeight));
      assert.ok(plotting > 8, `the plotting area is meaningful (${plotting.toFixed(2)}px)`);
      assert.deepEqual(
        days.slice(0, 2).map((day) => day.barHeight),
        [2, 2],
        "Time keeps its 2 px minimum on Monday and Tuesday",
      );
      assert.ok(
        Math.abs(days[2]!.barHeight - days[3]!.barHeight) <= 0.1,
        `Wednesday (${days[2]!.barHeight.toFixed(2)}px) and Thursday (${days[3]!.barHeight.toFixed(2)}px) keep equal half-height bars`,
      );
      assert.ok(
        Math.abs(days[3]!.barHeight - plotting / 2) <= 0.5,
        `Thursday keeps half the drawing height (${days[3]!.barHeight.toFixed(2)}px against ${(plotting / 2).toFixed(2)}px)`,
      );
      assert.ok(
        Math.abs(days[4]!.barHeight - plotting) <= 0.5,
        `Friday fills the drawing height (${days[4]!.barHeight.toFixed(2)}px against ${plotting.toFixed(2)}px)`,
      );
      const weekend = days.slice(5);
      assert.ok(weekend.every((day) => day.zero), "the weekend is marked empty");
      assert.ok(weekend.every((day) => Math.abs(day.barHeight - 2) <= 0.1), "the weekend marks are 2 px tall");
      assert.ok(sameComputedColor(weekend[0]!.barColour, weekend[1]!.barColour), "the two weekend marks match");
      for (const day of weekend) {
        assert.ok(
          computedContrast(day.barColour, reading.surface) < computedContrast(days[0]!.barColour, reading.surface),
          `${day.date}: the zero mark reads quieter than Monday's bar`,
        );
      }
    });
  });

  it("D2: Home's fractional week draws every positive bar against Friday's drawing space", async () => {
    const clock = { now: () => FRIDAY };
    const { store, base } = await startApp(clock);
    await fractionalSeed(store);
    await browserFixture.withPage({ origin: base, path: "/" }, { width: 390, theme: "dark" }, async (page) => {
      const panel = page.locator('[data-week-panel="home"]');
      assert.equal(await panel.isVisible(), true, "the Home weekly panel is drawn");
      const reading = await readPanel(page, "home");
      const { days } = reading;
      assert.equal(days.length, 7, "seven day columns");
      assert.deepEqual(days.map((day) => day.date), WEEK_DATES, "ordered Mon\u2013Sun dates");
      assert.deepEqual(days.map((day) => day.value), [...D2_VALUES], "the seven visible fractional values");
      assert.deepEqual(days.map((day) => day.weekday), WEEKDAY_NAMES, "the weekday labels keep their Monday-first order");
      assert.deepEqual(days.map((day) => day.current), WEEK_DATES.map((date) => date === "2026-12-18"), "only the current Friday is highlighted");
      assert.deepEqual(days.map((day) => day.share), derivedShares(D2_HOURS), "the rounded shares stay available for compatibility");
      assert.deepEqual(
        await panel.locator("[data-week-link]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-week-link"))),
        ["log-time", "open-time", "drafts", "unbilled", "invoice-preview"],
        "Home keeps Log time, Open Time and its three shortcuts",
      );

      const baseline = days[0]!.barBottom;
      assert.ok(
        days.every((day) => Math.abs(day.barBottom - baseline) <= 0.1),
        `every bar and zero mark ends on one baseline (${days.map((day) => day.barBottom.toFixed(2)).join(", ")})`,
      );

      // Friday's own drawing space, derived independently from its column.
      const friday = days[4]!;
      const available = availableHeightOf(friday);
      assert.ok(available > 8, `the drawing space is meaningful (${available.toFixed(2)}px)`);
      assert.ok(
        Math.abs(friday.barHeight - available) <= 0.1,
        `Friday fills the drawing space (${friday.barHeight.toFixed(2)}px against ${available.toFixed(2)}px)`,
      );
      for (let index = 0; index < 5; index += 1) {
        const day = days[index]!;
        const expected = (available * D2_MINUTES[index]!) / D2_MINUTES[4]!;
        assert.ok(
          Math.abs(day.barHeight - expected) <= 0.1,
          `${day.date}: ${D2_MINUTES[index]} of ${D2_MINUTES[4]} minutes is ${day.barHeight.toFixed(3)}px against ${available.toFixed(3)}px available (expected ${expected.toFixed(3)}px)`,
        );
      }
      for (let index = 1; index < 5; index += 1) {
        const shorter = days[index - 1]!;
        const taller = days[index]!;
        assert.ok(
          taller.barHeight > shorter.barHeight,
          `${taller.date} (${taller.barHeight.toFixed(3)}px) rises above ${shorter.date} (${shorter.barHeight.toFixed(3)}px)`,
        );
      }

      // The labels stay separate from the bars and fully visible.
      for (const day of days) {
        assert.ok(day.hoursHeight > 0, `${day.date}: the hour label has height`);
        assert.ok(day.labelHeight > 0, `${day.date}: the weekday label has height`);
        assert.ok(day.barTop >= day.valueBottom - 0.5, `${day.date}: the bar clears the hour label above it`);
        assert.ok(day.barBottom <= day.labelTop + 0.5, `${day.date}: the bar ends above its weekday label`);
        assert.ok(day.dayBottom >= day.labelBottom - 0.5, `${day.date}: the weekday label stays inside its column`);
      }

      // The weekend shows two matching subdued 2 px zero marks.
      const weekend = days.slice(5);
      assert.ok(weekend.every((day) => day.zero), "the weekend is marked empty");
      assert.ok(weekend.every((day) => Math.abs(day.barHeight - 2) <= 0.1), "the weekend marks are 2 px tall");
      assert.ok(sameComputedColor(weekend[0]!.barColour, weekend[1]!.barColour), "the two weekend marks match");
      for (const day of weekend) {
        assert.ok(
          computedContrast(day.barColour, reading.surface) < computedContrast(days[0]!.barColour, reading.surface),
          `${day.date}: the zero mark reads quieter than Monday's bar`,
        );
      }
    });
  });

  it("D2/D3: the registered Home panel sits between the tiles and Task agenda and keeps its own shortcuts and headings", async () => {
    const clock = { now: () => FRIDAY };
    const { store, base } = await startApp(clock);
    await sampleSeed(store);
    await browserFixture.withPage({ origin: base, path: "/" }, { width: 1366, theme: "light" }, async (page) => {
      const main = page.locator("#main");
      assert.equal(await main.getByRole("heading", { level: 1 }).innerText(), "Workspace overview", "Home's heading");
      const cards = await page.locator("[data-card]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-card")));
      assert.deepEqual(cards, ["overdue", "due", "waiting"], "the three attention tiles in order");
      assert.equal(await page.getByRole("link", { name: /Add task/u }).getAttribute("href"), "/new/task", "Home's Add task action");
      const panel = page.locator('[data-week-panel="home"]');
      assert.equal(await panel.getByRole("heading", { name: "Time this week" }).isVisible(), true, "the clock heading");
      assert.equal(await panel.locator("[data-week-range]").innerText(), "14\u201320 Dec", "the week range");
      const links = await panel.locator("[data-week-link]").evaluateAll((nodes) =>
        nodes.map((node) => [node.getAttribute("data-week-link"), node.getAttribute("href")]),
      );
      assert.deepEqual(links, [
        ["log-time", "/new/time-entry"],
        ["open-time", "/time"],
        ["drafts", "/time#drafts"],
        ["unbilled", "/time#unbilled"],
        ["invoice-preview", "/time/invoice-memo"],
      ], "Home keeps Log time, Open Time and the three shortcuts");
      assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", "the sample total");
      assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", "the sample target");
      assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", "the sample billable hours");
      assert.equal(await panel.locator("[data-week-drafts]").innerText(), "2", "two drafts");
      assert.equal(await panel.locator("[data-week-unbilled]").innerText(), "16.5 h", "the unbilled total");
      assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).getAttribute("aria-valuenow"), "80", "an 80% meter");
      // Placement: tiles, then the weekly panel, then Task agenda with Open board.
      const order = await page.evaluate(() => {
        const tiers = Array.from(document.querySelectorAll("[data-card]"));
        const panelNode = document.querySelector('[data-week-panel="home"]');
        const agenda = Array.from(document.querySelectorAll("h2")).find((node) => node.textContent?.includes("Task agenda"));
        const precedes = (a: Element | null | undefined, b: Element | null | undefined): boolean =>
          a !== null && a !== undefined && b !== null && b !== undefined &&
          ((a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
        return {
          tiles: tiers.length,
          afterTiles: tiers.every((tile) => precedes(tile, panelNode)),
          beforeAgenda: precedes(panelNode, agenda),
          openBoard: document.querySelector('a[href="/kanban"]') !== null,
        };
      });
      assert.equal(order.tiles, 3, "three tiles are present");
      assert.equal(order.afterTiles, true, "the weekly panel follows the tiles");
      assert.equal(order.beforeAgenda, true, "the weekly panel precedes Task agenda");
      assert.equal(order.openBoard, true, "Open board still opens /kanban");
    });
  });

  it("D2/D3: the registered Time panel sits below the heading actions and above the ledger, grouping the heading with its date opposite Confirmed hours", async () => {
    for (const viewport of VIEWPORTS) {
      for (const theme of ["light", "dark"] as const) {
        const where = `${viewport.width}px ${theme}`;
        const clock = { now: () => FRIDAY };
        const { store, base } = await startApp(clock);
        await sampleSeed(store);
        await browserFixture.withPage({ origin: base, path: "/time" }, { width: viewport.width, theme }, async (page) => {
          assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Time", `${where}: Time's heading`);
          for (const name of ["Settings", "Start timer", "Log time"]) {
            assert.equal(
              await page.getByRole("button", { name }).or(page.getByRole("link", { name })).first().isVisible(),
              true,
              `${where}: ${name} is visible in Time's header`,
            );
          }
          assert.equal(
            await page.getByRole("link", { name: "Log time" }).first().getAttribute("href"),
            "/new/time-entry",
            `${where}: Log time opens /new/time-entry`,
          );
          const panel = page.locator('[data-week-panel="time"]');
          assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, `${where}: Time labels Confirmed hours`);
          assert.equal(await panel.getByText("Time this week", { exact: true }).isVisible(), true, `${where}: the clock heading`);
          assert.equal(await panel.locator("[data-week-range]").innerText(), "14\u201320 Dec", `${where}: the week range`);
          const links = await panel.locator("[data-week-link]").evaluateAll((nodes) =>
            nodes.map((node) => [node.getAttribute("data-week-link"), node.getAttribute("href")]),
          );
          assert.deepEqual(links, [
            ["drafts", "/time#drafts"],
            ["unbilled", "/time#unbilled"],
            ["invoice-preview", "/time/invoice-memo"],
          ], `${where}: Time keeps its three shortcuts and no Home actions`);
          assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", `${where}: the sample total`);
          assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", `${where}: the sample billable hours`);
          assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).getAttribute("aria-valuenow"), "80", `${where}: an 80% meter`);

          // Rendered vertical order: heading actions, then the weekly panel, then the ledger.
          const actionsBox = await renderedBox(page.locator("[data-ledger-actions]"), `${where}: the heading actions`);
          const panelBox = await renderedBox(panel, `${where}: the weekly panel`);
          const ledgerBox = await renderedBox(page.locator("[data-ledger]"), `${where}: the ledger`);
          assert.ok(actionsBox.bottom <= panelBox.top + 1, `${where}: the weekly panel follows the heading actions`);
          assert.ok(panelBox.bottom <= ledgerBox.top + 1, `${where}: the weekly panel precedes the ledger`);
          assert.equal(await page.locator('[data-ledger-drafts="time"]').count(), 1, `${where}: the drafts column stays registered`);

          // The heading and date form one compact left group; Confirmed hours ends
          // at the header's content edge opposite it.
          const header = await headerOf(page, "time");
          assert.ok(header.qualifier !== null, `${where}: Confirmed hours is drawn`);
          const qualifier = header.qualifier!;
          assert.ok(
            Math.abs(qualifier.right - header.contentRight) <= 2,
            `${where}: Confirmed hours ends at the header's content edge (ends ${qualifier.right.toFixed(1)}, edge ${header.contentRight.toFixed(1)})`,
          );
          assert.ok(header.headingBox.left >= header.contentLeft - 1, `${where}: the heading starts at the header's content edge`);
          assert.ok(
            header.heading.right < qualifier.left,
            `${where}: Confirmed hours sits opposite the heading group`,
          );
          const onOneLine = header.range.left >= header.heading.right - 1;
          const onNextLine = header.range.top >= header.heading.bottom - 1;
          if (viewport.width >= 1366) {
            assert.ok(onOneLine, `${where}: the date sits beside the heading on desktop (heading ends ${header.heading.right.toFixed(1)}, date starts ${header.range.left.toFixed(1)})`);
            assert.ok(
              Math.abs(header.range.top - header.heading.top) <= header.heading.height,
              `${where}: the date shares the heading's line on desktop`,
            );
            assert.ok(
              header.range.left - header.heading.right <= 32,
              `${where}: the date sits close to its heading (gap ${(header.range.left - header.heading.right).toFixed(1)}px)`,
            );
          } else {
            assert.ok(onNextLine, `${where}: the date sits directly below the heading on the phone (heading ends ${header.heading.bottom.toFixed(1)}, date starts ${header.range.top.toFixed(1)})`);
            assert.ok(
              header.range.top - header.heading.bottom <= 16,
              `${where}: the date follows the heading closely (gap ${(header.range.top - header.heading.bottom).toFixed(1)}px)`,
            );
            assert.ok(
              Math.abs(header.range.left - header.headingBox.left) <= 1,
              `${where}: the date shares the heading's left edge`,
            );
            assert.ok(
              header.range.right <= qualifier.left + 1,
              `${where}: the date stays in the left column beside Confirmed hours`,
            );
          }
        });
      }
    }
  });

  it("D2: at 390 px the panel presents header, metrics, one seven-day row and stacked shortcuts in order, and fits the viewport", async () => {
    for (const route of ROUTES) {
      for (const theme of ["light", "dark"] as const) {
        const where = `phone ${route.path} ${theme}`;
        const clock = { now: () => FRIDAY };
        const { store, base } = await startApp(clock);
        await sampleSeed(store);
        await browserFixture.withPage({ origin: base, path: route.path }, { width: 390, theme }, async (page) => {
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(overflow <= 1, `${where}: the page does not scroll sideways (overflow ${overflow})`);
          const panel = page.locator(`[data-week-panel="${route.mode}"]`);
          const panelBox = await renderedBox(panel, `${where}: the weekly panel`);
          assert.ok(panelBox.left >= -1 && panelBox.right <= 391, `${where}: the panel fits the viewport`);
          const header = await headerOf(page, route.mode);
          assert.ok(header.range.top >= header.heading.bottom - 1, `${where}: the range sits below the heading`);
          if (route.mode === "time") {
            assert.ok(header.qualifier !== null, `${where}: Time labels Confirmed hours`);
            assert.ok(header.qualifier!.left > header.heading.left, `${where}: Confirmed hours sits in the second column`);
            assert.ok(
              header.qualifier!.right <= header.contentRight + 2,
              `${where}: Confirmed hours stays inside the header`,
            );
            assert.ok(
              header.range.right <= header.qualifier!.left + 1,
              `${where}: the range stays beside Confirmed hours`,
            );
          } else {
            assert.ok(header.actions !== null, `${where}: Home keeps its two weekly actions`);
            assert.ok(header.actions!.left > header.heading.left, `${where}: the actions sit in the second column`);
            assert.ok(header.actions!.right <= header.contentRight + 2, `${where}: the actions stay inside the header`);
            assert.equal(await panel.locator("[data-week-link]").count(), 5, `${where}: Home keeps Log time, Open Time and three shortcuts`);
          }
          // The header's second column lines up with the heading and date group.
          const opposite = route.mode === "time" ? header.qualifier : header.actions;
          assert.ok(opposite !== null, `${where}: the header's second column is drawn`);
          assert.ok(
            Math.abs(opposite!.top - header.heading.top) <= header.heading.height + header.range.height,
            `${where}: the ${route.mode === "time" ? "Confirmed hours" : "weekly actions"} aligns with the heading and date group (column top ${opposite!.top.toFixed(1)}, heading top ${header.heading.top.toFixed(1)})`,
          );
          // The figures share one row above the meter, ordered left to right, and
          // the meter track spans their combined width.
          assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", `${where}: the confirmed total`);
          assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", `${where}: the target`);
          assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", `${where}: the billable hours`);
          assert.match(
            await panel.locator("[data-week-billable]").evaluate((element) => element.parentElement?.textContent ?? ""),
            /16\.5 h\s+billable/u,
            `${where}: the billable phrase reads 16.5 h billable`,
          );
          const total = await figureOf(page, route.mode, "data-week-total");
          const target = await figureOf(page, route.mode, "data-week-target");
          const billable = await billablePhrase(page, route.mode);
          assert.ok(total.right <= target.left + 1, `${where}: the total precedes the target (${total.right.toFixed(1)} \u2264 ${target.left.toFixed(1)})`);
          assert.ok(target.right <= billable.left + 1, `${where}: the target precedes the billable phrase (${target.right.toFixed(1)} \u2264 ${billable.left.toFixed(1)})`);
          for (const [name, box] of [["total", total], ["target", target], ["billable", billable]] as const) {
            assert.ok(
              box.top < target.bottom + 1 && box.bottom > total.top - 1,
              `${where}: the ${name} shares one row with the total`,
            );
          }
          const meter = await groupBox(page, route.mode, '[role="meter"]');
          assert.ok(meter.top >= total.bottom - 1, `${where}: the meter lies beneath the figures`);
          assert.ok(meter.left <= total.left + 1, `${where}: the meter starts at the total's side (${meter.left.toFixed(1)} \u2264 ${total.left.toFixed(1)})`);
          assert.ok(meter.right >= billable.right - 1, `${where}: the meter reaches the billable phrase's side (${meter.right.toFixed(1)} \u2265 ${billable.right.toFixed(1)})`);
          const fill = await panel.locator("[data-week-meter-fill]").evaluate((node) => ({
            fill: (node as HTMLElement).offsetWidth,
            track: (node.parentElement as HTMLElement).offsetWidth,
            percent: Number(node.parentElement?.getAttribute("aria-valuenow") ?? "NaN"),
          }));
          assert.equal(fill.percent, 80, `${where}: the named meter reads 80 percent`);
          assert.ok(
            Math.abs(fill.fill / fill.track * 100 - 80) <= 2,
            `${where}: the fill represents 80% of the track (${fill.fill} of ${fill.track})`,
          );
          // Seven ordered daily values in one row with Friday highlighted.
          assert.deepEqual(await panel.locator("[data-day]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-day"))), WEEK_DATES, `${where}: seven ordered days`);
          assert.deepEqual(await panel.locator("[data-day-hours]").allInnerTexts(), ["4.5", "5", "3.5", "5.5", "1.5", "0", "0"], `${where}: the seven ordered daily values`);
          const days = await panel.locator("[data-day]").evaluateAll((nodes) => nodes.map((node) => {
            const rect = node.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          }));
          const firstDay = days[0]!;
          assert.ok(days.every((day) => Math.abs(day.top - firstDay.top) <= 1 && Math.abs(day.bottom - firstDay.bottom) <= 1), `${where}: the seven days share one row`);
          assert.ok(days.every((day, index) => index === 0 || day.left >= days[index - 1]!.right - 1), `${where}: the days are ordered left to right without overlap`);
          assert.equal(await panel.locator('[data-day="2026-12-18"]').getAttribute("aria-current"), "date", `${where}: Friday stays highlighted`);
          assert.ok(firstDay.top >= meter.bottom - 1, `${where}: the chart follows the meter`);
          assert.ok(firstDay.left >= meter.left - 1 && days[6]!.right <= meter.right + 1, `${where}: the chart spans the panel's width`);
          // Three vertically ordered, aligned, non-overlapping shortcuts.
          const shortcutBoxes = await panel.locator("[data-week-link]").evaluateAll((nodes) =>
            nodes
              .filter((node) => ["drafts", "unbilled", "invoice-preview"].includes(node.getAttribute("data-week-link") ?? ""))
              .map((node) => {
                const rect = node.getBoundingClientRect();
                return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, key: node.getAttribute("data-week-link") ?? "" };
              }),
          );
          assert.deepEqual(shortcutBoxes.map((box) => box.key), ["drafts", "unbilled", "invoice-preview"], `${where}: the three shortcuts are in order`);
          assert.ok(shortcutBoxes.every((box) => box.top >= firstDay.bottom - 1), `${where}: the shortcuts follow the chart`);
          assert.ok(shortcutBoxes[0]!.top < shortcutBoxes[1]!.top && shortcutBoxes[1]!.top < shortcutBoxes[2]!.top, `${where}: the three shortcuts are stacked`);
          assert.ok(shortcutBoxes.every((box) => Math.abs(box.left - shortcutBoxes[0]!.left) <= 1), `${where}: the stacked shortcuts share a left edge`);
          assert.ok(shortcutBoxes.every((box, index) => index === 0 || box.top >= shortcutBoxes[index - 1]!.bottom - 1), `${where}: the shortcuts do not overlap`);
          for (const box of shortcutBoxes) {
            assert.ok(box.right <= 391 && box.left >= -1, `${where}: every shortcut stays inside the viewport`);
          }
          // Visible text and controls stay unclipped and clear of each other.
          const clipped = await panel.evaluate((root) => {
            const problems: string[] = [];
            const panelRect = root.getBoundingClientRect();
            for (const node of Array.from(root.querySelectorAll("a,strong,span,b,time,button,select,input"))) {
              const rect = node.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) continue;
              const label = (node.textContent ?? "").trim().slice(0, 24);
              if (rect.left < panelRect.left - 1 || rect.right > panelRect.right + 1) {
                problems.push(`${label} leaves the panel (${rect.left.toFixed(1)}\u2013${rect.right.toFixed(1)} against ${panelRect.left.toFixed(1)}\u2013${panelRect.right.toFixed(1)})`);
              }
              if ((node as HTMLElement).scrollWidth > Math.ceil(rect.width) + 1 && node.children.length === 0 && (node.textContent ?? "").trim() !== "") {
                problems.push(`${label} is clipped (${(node as HTMLElement).scrollWidth} in ${rect.width})`);
              }
            }
            return problems;
          });
          assert.deepEqual(clipped, [], `${where}: no visible text or control leaves the panel or is clipped`);
        });
      }
    }
  });

  it("D2: at 1366 px the metrics, chart and shortcuts occupy three adjacent columns", async () => {
    for (const route of ROUTES) {
      for (const theme of ["light", "dark"] as const) {
        const where = `desktop ${route.path} ${theme}`;
        const clock = { now: () => FRIDAY };
        const { store, base } = await startApp(clock);
        await sampleSeed(store);
        await browserFixture.withPage({ origin: base, path: route.path }, { width: 1366, theme }, async (page) => {
          const panel = page.locator(`[data-week-panel="${route.mode}"]`);
          const panelBox = await renderedBox(panel, `${where}: the weekly panel`);
          assert.ok(panelBox.right <= 1366 && panelBox.left >= 0, `${where}: the panel fits the viewport`);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(overflow <= 1, `${where}: the page does not scroll sideways (overflow ${overflow})`);
          // The three group bounds come from the visible figures and meter, the
          // seven daily items and the three identified review links.
          const figures = await figuresGroup(page, route.mode);
          const chart = await chartGroup(page, route.mode);
          const shortcuts = await reviewGroup(page, route.mode);
          const meter = await groupBox(page, route.mode, '[role="meter"]');
          const total = await figureOf(page, route.mode, "data-week-total");
          const billable = await billablePhrase(page, route.mode);
          const target = await figureOf(page, route.mode, "data-week-target");
          // The figures stack around the meter: total and target above it, billable below.
          assert.ok(total.bottom <= meter.top + 1, `${where}: the total sits above the meter (${total.bottom.toFixed(1)} \u2264 ${meter.top.toFixed(1)})`);
          assert.ok(target.bottom <= meter.top + 1, `${where}: the target sits above the meter`);
          assert.ok(billable.top >= meter.bottom - 1, `${where}: the billable phrase sits below the meter (${billable.top.toFixed(1)} \u2265 ${meter.bottom.toFixed(1)})`);
          assert.ok(Math.abs(total.left - meter.left) <= 1, `${where}: the total aligns with the meter's side`);
          assert.ok(Math.abs(billable.left - meter.left) <= 1, `${where}: the billable phrase aligns with the meter's side`);
          // Adjacent, non-overlapping columns with a small proximity gap and shared top.
          const acceptableGap = 40;
          assert.ok(
            chart.left >= figures.right - 1 && chart.left - figures.right <= acceptableGap,
            `${where}: the chart sits beside the figures (gap ${(chart.left - figures.right).toFixed(1)}px)`,
          );
          assert.ok(
            shortcuts.left >= chart.right - 1 && shortcuts.left - chart.right <= acceptableGap,
            `${where}: the shortcuts sit beside the chart (gap ${(shortcuts.left - chart.right).toFixed(1)}px)`,
          );
          assert.ok(
            Math.abs(chart.top - figures.top) < 120 && Math.abs(shortcuts.top - figures.top) < 120,
            `${where}: the three columns start alongside each other`,
          );
          assert.ok(chart.right <= shortcuts.left + 1, `${where}: the chart column ends before the shortcut column`);
          // Ordered chart and shortcuts, and the panel's own mode-specific controls.
          assert.deepEqual(
            await panel.locator("[data-day]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-day"))),
            WEEK_DATES,
            `${where}: the seven days keep their order`,
          );
          assert.deepEqual(
            await panel.locator("[data-week-link]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-week-link"))),
            route.mode === "home"
              ? ["log-time", "open-time", "drafts", "unbilled", "invoice-preview"]
              : ["drafts", "unbilled", "invoice-preview"],
            `${where}: the weekly links keep their order`,
          );
          const header = await headerOf(page, route.mode);
          if (route.mode === "home") {
            assert.ok(header.actions !== null, `${where}: Home keeps its two weekly actions`);
            assert.equal(await panel.getByRole("link", { name: "Log time" }).getAttribute("href"), "/new/time-entry", `${where}: Home's Log time destination`);
            assert.equal(await panel.getByRole("link", { name: "Open Time" }).getAttribute("href"), "/time", `${where}: Home's Open Time destination`);
          } else {
            assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, `${where}: Time labels Confirmed hours`);
            assert.equal(await panel.locator("[data-week-actions]").count(), 0, `${where}: Time carries no Home actions`);
          }
        });
      }
    }
  });
});
