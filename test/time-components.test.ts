/**
 * The shared weekly panel, Start timer dialog, Time settings dialog and idle
 * preview: one focused case per Done item plus the placement, all-zero week,
 * over-target week, submitted field names, preview isolation and narrow-screen
 * reflow checks. Browser cases render the real shared shell through
 * `renderPage`, serve its headers and the shared stylesheet in headless
 * Chromium, and read the page by visible text, accessible roles and the
 * components' own data hooks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { renderPage } from "../src/html.ts";
import { layoutContextFor, type LayoutContext } from "../src/layout.ts";
import {
  renderIdlePreview,
  renderStartTimerDialog,
  renderTimeSettingsDialog,
  renderWeeklyPanel,
  startTimerTrigger,
  timeSettingsTrigger,
  weekRangeLabel,
  type TimeComponentsInput,
} from "../src/time-components.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import {
  computedContrast,
  computedStyle,
  isPaintedColor,
  sameComputedColor,
  withDetachedPage,
  type BrowserPage,
} from "./browser-styles.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";

const NOW = new Date("2026-12-18T10:00:00.000Z");
const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-components-"));
  roots.push(dir);
  return dir;
}

async function freshStore(): Promise<Store> {
  const store = await openStore(tempDir(), { now: () => new Date("2026-12-18T08:00:00.000Z") });
  stores.push(store);
  return store;
}

/** One workspace with two clients, engagements, projects and the sample week. */
async function seeded(): Promise<{ readonly store: Store; readonly snapshot: Snapshot }> {
  const store = await freshStore();
  await store.createClient({ name: "Northwind Advisory" });
  await store.createClient({ name: "Harbor Lane Studio" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({ clientId: "client-2", name: "Brand Audit" });
  await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  await store.createProject({ engagementId: "engagement-2", name: "Pricing Study" });
  const days = [
    ["2026-12-14", 270, "billable"],
    ["2026-12-15", 300, "billable"],
    ["2026-12-16", 210, "learning"],
    ["2026-12-17", 330, "billable"],
    ["2026-12-18", 90, "billable"],
  ] as const;
  for (const [date, minutes, type] of days) {
    await store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      date,
      minutes,
      kind: "prep",
      type,
      description: `Work on ${date}`,
      state: "confirmed",
      source: "manual",
    });
  }
  for (const date of ["2026-12-17", "2026-12-16"]) {
    await store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      date,
      minutes: 30,
      kind: "prep",
      type: "billable",
      description: `Draft on ${date}`,
      state: "draft",
      source: "manual",
    });
  }
  return { store, snapshot: store.snapshot() };
}

function layout(snapshot: Snapshot): LayoutContext {
  return { ...layoutContextFor("/time", snapshot), editor: true };
}

async function openPage(
  page: BrowserPage,
  rendered: ReturnType<typeof renderPage>,
  origin = "http://time-components.test",
): Promise<{ readonly requests: string[] }> {
  const requests: string[] = [];
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      await route.fulfill({ status: 200, headers: { ...rendered.headers }, body: rendered.html });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/css; charset=utf-8" },
        body: UI_STYLE,
      });
      return;
    }
    if (url.pathname === "/favicon.ico") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    requests.push(`${request.method()} ${url.pathname}`);
    await route.abort();
  });
  await page.goto(`${origin}/`, { waitUntil: "load" });
  return { requests };
}

async function showPopover(page: BrowserPage, id: string): Promise<void> {
  await page.locator(`#${id}`).evaluate((element) => {
    (element as HTMLElement & { showPopover?: () => void }).showPopover?.();
  });
}

/** The local Friday 18 December 2026 the weekly fixtures are read at. */
const FRIDAY = new Date(2026, 11, 18, 10, 0);
/** The sample week's confirmed minutes per Mon\u2013Sun day. */
const SAMPLE_MINUTES = [270, 300, 210, 330, 90, 0, 0] as const;
const SAMPLE_HOURS = SAMPLE_MINUTES.map((minutes) => minutes / 60);
const SAMPLE_VALUES = ["4.5", "5", "3.5", "5.5", "1.5", "0", "0"] as const;
const WEEK_DATES = [
  "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20",
] as const;
const VIEWPORTS = [
  { width: 1366, theme: "light" },
  { width: 390, theme: "dark" },
] as const;
const MODES = ["home", "time"] as const;

/** The independent share the renderer should draw: round(100 \u00d7 hours / maximum). */
function derivedShares(hours: readonly number[]): readonly number[] {
  const largest = Math.max(...hours);
  return hours.map((value) => (largest <= 0 ? 0 : Math.round((100 * value) / largest)));
}

/** One day's value, drawing area, bar and label as the browser lays them out. */
interface DayReading {
  readonly date: string;
  readonly value: string;
  readonly weekday: string;
  readonly current: boolean;
  readonly zero: boolean;
  readonly share: number;
  readonly plotWidth: number;
  readonly plotHeight: number;
  readonly plotTop: number;
  readonly plotBottom: number;
  readonly barTop: number;
  readonly barBottom: number;
  readonly barHeight: number;
  readonly barWidth: number;
  readonly barColour: string;
  readonly valueBottom: number;
  readonly labelTop: number;
}

/** Read one weekly panel's seven days and its own painted surface. */
async function readWeek(
  page: BrowserPage,
  mode: string,
): Promise<{ readonly surface: string; readonly days: readonly DayReading[]; readonly fills: readonly number[] }> {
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
      return {
        date: day.getAttribute("data-day") ?? "",
        value: hours?.textContent ?? "",
        weekday: label?.textContent ?? "",
        current: day.getAttribute("aria-current") === "date",
        zero: day.getAttribute("data-zero") === "true",
        share: Number(bar?.getAttribute("data-day-share") ?? "NaN"),
        plotWidth: plotBox?.width ?? 0,
        plotHeight: plotBox?.height ?? 0,
        plotTop: plotBox?.top ?? 0,
        plotBottom: plotBox?.bottom ?? 0,
        barTop: barBox?.top ?? 0,
        barBottom: barBox?.bottom ?? 0,
        barHeight: barBox?.height ?? 0,
        barWidth: barBox?.width ?? 0,
        barColour: bar === null ? "" : getComputedStyle(bar).backgroundColor,
        valueBottom: hours?.getBoundingClientRect().bottom ?? 0,
        labelTop: label?.getBoundingClientRect().top ?? 0,
      };
    }),
  );
  const fills = await panel.locator("[data-week-meter-fill]").evaluateAll((nodes) =>
    nodes.map((node) => (node as HTMLElement).offsetWidth),
  );
  return { surface, days, fills };
}

/** Open the sample panel beside an empty week so both treatments are read in one theme. */
async function openSamplePanel(
  page: BrowserPage,
  sampleRendered: ReturnType<typeof renderPage>,
  mode: string,
  where: string,
): Promise<Awaited<ReturnType<typeof readWeek>>> {
  const second = await page.context().newPage();
  try {
    await openPage(second, sampleRendered);
    const reading = await readWeek(second, mode);
    assert.equal(reading.days.length, 7, `${where}: the reference sample has seven days`);
    return reading;
  } finally {
    await second.close();
  }
}

/**
 * Check one rendered week's proportional scale and empty-day treatment: the
 * shares derived independently from the supplied hours, the sample's strict
 * height order, one shared baseline, label clearance and each zero label's
 * short gap above its subdued 2 px mark.
 */
function assertWeekGeometry(
  reading: { readonly surface: string; readonly days: readonly DayReading[] },
  hours: readonly number[],
  where: string,
): void {
  const { surface, days } = reading;
  assert.equal(days.length, 7, `${where}: seven day columns`);
  assert.deepEqual(days.map((day) => day.date), [...WEEK_DATES], `${where}: ordered Mon\u2013Sun dates`);
  assert.deepEqual(
    days.map((day) => day.share),
    derivedShares(hours),
    `${where}: the recorded shares follow the supplied hours`,
  );
  const positive = days.filter((day) => !day.zero);
  const empty = days.filter((day) => day.zero);
  assert.equal(positive.length, hours.filter((value) => value > 0).length, `${where}: zero days are marked as such`);
  const heights = positive.map((day) => day.plotHeight);
  const plotting = heights.length === 0 ? 0 : Math.max(...heights);
  if (positive.length > 0) {
    assert.ok(plotting > 8, `${where}: the positive plotting area is meaningful (${plotting}px)`);
  } else {
    assert.ok(plotting === 0, `${where}: an empty week draws no positive plotting area`);
    assert.ok(
      empty.every((day) => day.plotHeight === 2),
      `${where}: every empty day collapses its plot to the 2 px mark (${empty.map((day) => day.plotHeight).join(", ")})`,
    );
  }
  assert.ok(
    heights.every((height) => Math.abs(height - plotting) <= 1),
    `${where}: every positive day shares one plotting height (${heights.join(", ")})`,
  );
  for (const day of positive) {
    assert.ok(day.plotWidth > 0, `${where} ${day.date}: the drawing area has width`);
    const expected = Math.max(2, (plotting * (day.share ?? 0)) / 100);
    assert.ok(
      Math.abs(day.barHeight - expected) <= 2,
      `${where} ${day.date}: a ${day.share}% bar is ${day.barHeight}px against ${plotting}px (expected ${expected}px)`,
    );
    assert.ok(day.plotTop >= day.valueBottom - 0.5, `${where} ${day.date}: the drawing area clears the value above it`);
    assert.ok(day.plotBottom <= day.labelTop + 0.5, `${where} ${day.date}: the drawing area ends above the weekday label`);
    assert.ok(day.barBottom <= day.labelTop + 0.5, `${where} ${day.date}: the bar clears the weekday label`);
  }
  const sampleOrder = [3, 1, 0, 2, 4];
  if (positive.length === 5) {
    for (let index = 1; index < sampleOrder.length; index += 1) {
      const taller = positive.find((day) => day.date === WEEK_DATES[sampleOrder[index - 1]!]);
      const shorter = positive.find((day) => day.date === WEEK_DATES[sampleOrder[index]!]);
      assert.ok(
        taller !== undefined && shorter !== undefined && taller.barHeight > shorter.barHeight,
        `${where}: ${WEEK_DATES[sampleOrder[index - 1]!]} is taller than ${WEEK_DATES[sampleOrder[index]!]}`,
      );
    }
  }
  const baseline = (positive[0] ?? empty[0] ?? days[0])!.barBottom;
  assert.ok(
    days.every((day) => Math.abs(day.barBottom - baseline) <= 1),
    `${where}: every bar ends on one baseline (${days.map((day) => day.barBottom).join(", ")})`,
  );
  for (const day of empty) {
    assert.equal(day.value, "0", `${where} ${day.date}: an empty day still shows a numeric zero`);
    assert.equal(day.barHeight, 2, `${where} ${day.date}: the empty mark is 2 px tall`);
    assert.ok(day.barWidth > 0, `${where} ${day.date}: the empty mark has width`);
    assert.ok(isPaintedColor(day.barColour), `${where} ${day.date}: the empty mark is painted (${day.barColour})`);
    assert.ok(Math.abs(day.barBottom - baseline) <= 1, `${where} ${day.date}: the empty mark shares the baseline`);
    const gap = day.barTop - day.valueBottom;
    assert.ok(
      gap >= -0.5 && gap <= 6,
      `${where} ${day.date}: the zero label sits 0\u20136 px above its mark (gap ${gap}px)`,
    );
  }
  if (empty.length > 0 && positive.length > 0) {
    const monday = positive[0]!;
    const mondayContrast = computedContrast(monday.barColour, surface);
    for (const day of empty) {
      const contrast = computedContrast(day.barColour, surface);
      assert.ok(
        contrast < mondayContrast,
        `${where} ${day.date}: the empty mark reads ${contrast.toFixed(2)}:1 against Monday's ${mondayContrast.toFixed(2)}:1`,
      );
    }
    const firstEmpty = empty[0]!;
    assert.ok(
      empty.every((day) => sameComputedColor(day.barColour, firstEmpty.barColour)),
      `${where}: every empty day shares one subdued colour`,
    );
  }
}

describe("shared time components", () => {
  it("D1: the sample week shows 20 h of 25 h, 16.5 h billable, two drafts and an 80 percent meter, with proportional bars in both modes", async () => {
    const { snapshot } = await seeded();
    for (const mode of MODES) {
      const rendered = renderPage(
        "Time",
        renderWeeklyPanel({ snapshot, now: FRIDAY, prefix: `sample-${mode}` }, mode),
        layout(snapshot),
      );
      for (const viewport of VIEWPORTS) {
        const where = `${mode} ${viewport.width}px ${viewport.theme}`;
        await withDetachedPage(viewport, async (page) => {
          await openPage(page, rendered);
          const panel = page.locator(`[data-week-panel="${mode}"]`);
          assert.equal(await panel.getByText("Time this week", { exact: true }).isVisible(), true, `${where}: the heading`);
          assert.equal(await panel.locator("[data-week-range]").innerText(), "14\u201320 Dec", `${where}: the reference week range`);
          assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", `${where}: the confirmed total`);
          assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", `${where}: the target`);
          assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", `${where}: the billable hours`);
          assert.equal(await panel.locator("[data-week-drafts]").innerText(), "2", `${where}: two drafts`);
          assert.equal(await panel.locator("[data-week-unbilled]").innerText(), "16.5 h", `${where}: the unbilled confirmed billable hours`);
          if (mode === "time") {
            assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, `${where}: Time labels Confirmed hours`);
          } else {
            assert.equal(await panel.getByText("Confirmed hours", { exact: true }).count(), 0, `${where}: Home omits the Time label`);
            const logTime = panel.getByRole("link", { name: "Log time" });
            assert.equal(await logTime.getAttribute("href"), "/new/time-entry", `${where}: Home offers Log time`);
            const openTime = panel.getByRole("link", { name: "Open Time" });
            assert.equal(await openTime.getAttribute("href"), "/time", `${where}: Home offers Open Time`);
          }
          const meter = panel.getByRole("meter", { name: "Hours this week" });
          assert.equal(await meter.getAttribute("aria-valuenow"), "80", `${where}: the meter reads 80 percent`);
          assert.equal(await meter.getAttribute("aria-valuemin"), "0");
          assert.equal(await meter.getAttribute("aria-valuemax"), "100");
          assert.match(await meter.getAttribute("aria-valuetext") ?? "", /20 h of 25 h target/u, `${where}: the meter carries the real hours`);
          assert.equal(await panel.locator("[data-day]").count(), 7, `${where}: seven ordered days`);
          assert.deepEqual(await panel.locator("[data-day-hours]").allInnerTexts(), [...SAMPLE_VALUES], `${where}: the seven daily values`);
          const dates = await panel.locator("[data-day] time").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("datetime")));
          assert.deepEqual(dates, [...WEEK_DATES], `${where}: every day keeps its stored date`);
          assert.deepEqual(await panel.locator("[data-day] time").allInnerTexts(), ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], `${where}: each day is named`);
          assert.equal(await panel.locator("[data-day][aria-current]").count(), 1, `${where}: only the reference day is current`);
          assert.equal(await panel.locator('[data-day="2026-12-18"]').getAttribute("aria-current"), "date", `${where}: Friday is current`);
          const shortcuts = panel.locator("[data-week-link]");
          assert.deepEqual(
            await shortcuts.evaluateAll((nodes) => nodes.map((node) => [node.getAttribute("data-week-link"), node.getAttribute("href")])),
            mode === "home"
              ? [
                  ["log-time", "/new/time-entry"],
                  ["open-time", "/time"],
                  ["drafts", "/time#drafts"],
                  ["unbilled", "/time#unbilled"],
                  ["invoice-preview", "/time/invoice-memo"],
                ]
              : [
                  ["drafts", "/time#drafts"],
                  ["unbilled", "/time#unbilled"],
                  ["invoice-preview", "/time/invoice-memo"],
                ],
            `${where}: the panel keeps its real destinations`,
          );
          const reading = await readWeek(page, mode);
          assertWeekGeometry(reading, SAMPLE_HOURS, where);
          assert.deepEqual(reading.days.map((day) => day.share), [82, 91, 64, 100, 27, 0, 0], `${where}: the sample shares`);
          const weekend = reading.days.filter((day) => day.zero);
          assert.ok(weekend.every((day) => !day.current), `${where}: the empty sample days are the weekend`);
        });
      }
    }
  });

  it("shows an all-zero week without dividing by zero and caps the fill above target while keeping the real total", async () => {
    const emptyStore = await freshStore();
    await emptyStore.updateTimeSettings({ weekly_target_hours: 25 });
    for (const mode of MODES) {
      const empty = renderWeeklyPanel({ snapshot: emptyStore.snapshot(), now: FRIDAY, prefix: `empty-${mode}` }, mode);
      assert.ok(!/NaN|Infinity/u.test(empty), "no division by zero leaks into the markup");
      assert.match(empty, /data-week-total>0 h</u, "an empty week reads zero hours");
      assert.match(empty, /aria-valuenow="0"/u, "an empty week reads zero percent");
      const rendered = renderPage("Time", empty, layout(emptyStore.snapshot()));
      const { snapshot } = await seeded();
      const sampleRendered = renderPage(
        "Time",
        renderWeeklyPanel({ snapshot, now: FRIDAY, prefix: `empty-ref-${mode}` }, mode),
        layout(snapshot),
      );
      for (const viewport of VIEWPORTS) {
        const where = `empty ${mode} ${viewport.width}px ${viewport.theme}`;
        await withDetachedPage(viewport, async (page) => {
          await openPage(page, rendered);
          const panel = page.locator(`[data-week-panel="${mode}"]`);
          assert.equal(await panel.locator("[data-week-total]").innerText(), "0 h", `${where}: 0 h`);
          assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", `${where}: the target`);
          const meter = panel.getByRole("meter", { name: "Hours this week" });
          assert.equal(await meter.getAttribute("aria-valuenow"), "0", `${where}: a zero meter`);
          assert.equal(await meter.getAttribute("aria-valuemax"), "100");
          const reading = await readWeek(page, mode);
          assertWeekGeometry(reading, SAMPLE_HOURS.map(() => 0), where);
          assert.ok(reading.days.every((day) => day.value === "0" && day.zero), `${where}: seven numeric zeroes`);
          assert.equal(await panel.locator('[data-day="2026-12-18"]').getAttribute("aria-current"), "date", `${where}: Friday stays current`);
          assert.ok(reading.days.every((day) => day.share === 0), `${where}: every day records a zero share`);
          assert.ok(reading.fills.every((width) => width === 0), `${where}: the meter track holds no fill`);
          const firstZero = reading.days[0]!;
          assert.ok(
            reading.days.every((day) => sameComputedColor(day.barColour, firstZero.barColour)),
            `${where}: all seven marks share one subdued colour`,
          );
          const sample = await openSamplePanel(page, sampleRendered, mode, where);
          const sampleWeekend = sample.days.filter((day) => day.zero);
          assert.ok(
            sampleWeekend.every((day) => sameComputedColor(day.barColour, firstZero.barColour)),
            `${where}: the empty marks match the sample weekend's subdued treatment`,
          );
          const sampleMonday = sample.days[0]!;
          assert.ok(
            computedContrast(firstZero.barColour, reading.surface) < computedContrast(sampleMonday.barColour, sample.surface),
            `${where}: the empty marks stay quieter than a working day's bar`,
          );
        });
      }
    }
    const { store } = await seeded();
    await store.updateTimeSettings({ weekly_target_hours: 1 });
    const over = renderWeeklyPanel({ snapshot: store.snapshot(), now: FRIDAY, prefix: "over" }, "time");
    assert.match(over, /data-week-total>20 h</u, "the real total stays 20 h");
    assert.match(over, /data-week-target>of 1 h target</u, "the target reads 1 h");
    assert.match(over, /aria-valuenow="100"/u, "the meter fill is capped at 100 percent");
    assert.match(over, /data-week-percent="2000"/u, "the unrounded percentage stays above target");
    const overRendered = renderPage("Time", over, layout(store.snapshot()));
    await withDetachedPage({ width: 390, theme: "dark" }, async (page) => {
      await openPage(page, overRendered);
      const panel = page.locator('[data-week-panel="time"]');
      assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", "the over-target total keeps 20 h");
      assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).getAttribute("aria-valuenow"), "100");
      const widths = await panel.locator("[data-week-meter-fill]").evaluate((node) => ({
        fill: (node as HTMLElement).offsetWidth,
        track: (node.parentElement as HTMLElement).offsetWidth,
      }));
      assert.ok(widths.track > 0 && widths.fill >= widths.track - 1 && widths.fill <= widths.track + 1, "the displayed fill stops at the track");
    });
  });

  it("Home mode supplies Log time and Open Time, and both modes expose the same shortcuts", async () => {
    const { snapshot } = await seeded();
    const home = renderWeeklyPanel({ snapshot, now: NOW, prefix: "home" }, "home");
    const time = renderWeeklyPanel({ snapshot, now: NOW, prefix: "time" }, "time");
    assert.match(home, /href="\/new\/time-entry"[^>]*data-week-link="log-time"/u, "Home offers Log time");
    assert.match(home, /href="\/time"[^>]*data-week-link="open-time"/u, "Home offers Open Time");
    assert.ok(!home.includes("Confirmed hours"), "Home does not label Confirmed hours");
    assert.ok(time.includes("Confirmed hours"), "Time labels Confirmed hours");
    for (const rendered of [home, time]) {
      assert.ok(rendered.includes('href="/time#drafts"'), "drafts shortcut");
      assert.ok(rendered.includes('href="/time#unbilled"'), "unbilled shortcut");
      assert.ok(rendered.includes('href="/time/invoice-memo"'), "invoice memo shortcut");
      assert.equal(rendered.match(/aria-current="date"/gu)?.length, 1, "one current day");
    }
    assert.equal(weekRangeLabel([{ date: "2026-11-30" }, { date: "2026-12-06" }]), "30 Nov\u20136 Dec");
    assert.equal(weekRangeLabel([{ date: "2026-12-28" }, { date: "2027-01-03" }]), "28 Dec 2026\u20133 Jan 2027");
  });
});

describe("start timer dialog", () => {
  it("D2: project-1 selects its stored client, engagement and project with Research, and a 42-minute session warns it saves a draft", async () => {
    const { store } = await seeded();
    await store.startTimer(
      { clientId: "client-1", engagementId: "engagement-1", kind: "research" },
      "",
    );
    const live = store.snapshot();
    // The store clock is fixed at 08:00Z; the reference instant is 10:00Z, so the
    // startedAt is canonical and the active minutes are read from the pause-adjusted
    // elapsed time between the stored start and NOW.
    assert.ok(live.runningTimer !== null, "a session is running");
    const rendered = renderPage(
      "Time",
      `${startTimerTrigger("start")}${renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "start" }, { projectId: "project-1" })}`,
      layout(live),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openPage(page, rendered);
      await page.locator('[data-start-timer-trigger="start"]').click();
      const dialog = page.locator("#start-start");
      assert.equal(await dialog.isVisible(), true, "the trigger opens the dialog");
      const selects = await dialog.locator("select").evaluateAll((nodes) =>
        nodes.map((node) => ({ name: node.getAttribute("name"), value: (node as HTMLSelectElement).value })),
      );
      assert.deepEqual(selects, [
        { name: "clientId", value: "client-1" },
        { name: "engagementId", value: "engagement-1" },
        { name: "projectId", value: "project-1" },
        { name: "kind", value: "research" },
      ], "the stored placement is selected with Research");
      assert.equal(await dialog.locator('[data-field="kind"] option:checked').innerText(), "Research");
      assert.equal(await dialog.locator('input[name="startedAt"]').inputValue(), live.runningTimer!.startedAt, "the canonical startedAt travels hidden");
      assert.equal(await dialog.getByRole("button", { name: "Start timer" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Close" }).isVisible(), true);
      const fieldNames = await dialog.locator("form").evaluate((form) =>
        Array.from(new FormData(form as HTMLFormElement).keys()).sort(),
      );
      assert.deepEqual(fieldNames, ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"]);
      assert.equal(await dialog.locator("form").getAttribute("action"), "/time/timer/start");
      assert.equal(await dialog.locator("form").getAttribute("method"), "post");
      const warning = dialog.locator("[data-replacement-text]");
      assert.match(await warning.innerText(), /^Starting a new timer saves the current \d+ minutes of research as a draft\.$/u, "the replacement wording names its minutes and kind");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await dialog.isVisible(), false, "Cancel dismisses the dialog");
    });
  });

  it("produces the exact 42-minute wording for a session started 42 active minutes before the reference instant", async () => {
    const { store } = await seeded();
    const start = new Date("2026-12-18T09:18:00.000Z").toISOString();
    const snapshot = {
      ...store.snapshot(),
      runningTimer: {
        clientId: "client-1",
        engagementId: "engagement-1",
        startedAt: start,
        kind: "research" as const,
        note: "",
        pausedMs: 60000,
        pauses: [["2026-12-18T09:30:00.000Z", "2026-12-18T09:31:00.000Z"] as const],
      },
    };
    // 09:18 -> 10:00 is 42 minutes; with a one-minute closed pause the active
    // time is 41 whole minutes, which the warning reads from the pause-adjusted
    // elapsed milliseconds the shared timer projection supplies.
    const rendered = renderStartTimerDialog({ snapshot, now: NOW, prefix: "exact" }, { projectId: "project-1" });
    assert.ok(rendered.includes("Starting a new timer saves the current 41 minutes of research as a draft."), "the pause-adjusted minutes are named");
    const unpaused = { ...snapshot, runningTimer: { ...snapshot.runningTimer!, pausedMs: 0, pauses: [] as readonly (readonly [string, string | null])[] } };
    const with42 = renderStartTimerDialog({ snapshot: unpaused, now: NOW, prefix: "exact42" }, { projectId: "project-1" });
    assert.ok(with42.includes("Starting a new timer saves the current 42 minutes of research as a draft."), "42 active minutes read as 42 minutes");
  });

  it("offers the real engagement choices for an ambiguous client, leaves the client unselected without placement, resolves an engagement to its client and reads the optional note by its visible label", async () => {
    const { store, snapshot } = await seeded();
    await store.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 120 });
    const live = store.snapshot();
    const ambiguous = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "amb" }, { clientId: "client-1" });
    const generic = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "gen" });
    const selected = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "eng" }, { engagementId: "engagement-2" });
    const submitted = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "note", values: { note: "Draft <script>", kind: "prep" } });
    // Raw HTML keeps the escaping and injection checks.
    assert.match(ambiguous, /value="" selected>Client only</u, "the engagement stays empty for a choice");
    assert.match(generic, /value="" selected>Choose a client</u, "no supplied placement leaves the client unselected");
    assert.ok(!generic.includes("data-replacement-warning"), "no session, no replacement warning");
    assert.match(submitted, /name="note" value="Draft &lt;script&gt;"/u, "submitted values are escaped once");

    const rendered = renderPage(
      "Time",
      startTimerTrigger("amb") +
        renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "amb" }, { clientId: "client-1" }) +
        startTimerTrigger("gen") +
        renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "gen" }) +
        startTimerTrigger("eng") +
        renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "eng" }, { engagementId: "engagement-2" }) +
        startTimerTrigger("note") +
        renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "note", values: { note: "Draft <script>", kind: "prep" } }, { engagementId: "engagement-1" }),
      layout(live),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openPage(page, rendered);

      // The ambiguous client offers both eligible engagements, with the empty
      // "Client only" choice selected and the existing explanation shown.
      await page.locator('[data-start-timer-trigger="amb"]').click();
      const amb = page.locator("#amb-start");
      assert.equal(await amb.isVisible(), true, "the ambiguous dialog opens");
      assert.equal(await amb.getByRole("combobox", { name: "Client", exact: true }).inputValue(), "client-1", "the ambiguous client stays selected");
      assert.equal(await amb.getByRole("combobox", { name: "Engagement" }).inputValue(), "", "no engagement is chosen yet");
      const ambChoices = await amb.getByRole("combobox", { name: "Engagement" }).locator("option").evaluateAll((nodes) =>
        nodes.map((node) => ({
          value: (node as HTMLOptionElement).value,
          label: (node.textContent ?? "").trim(),
          selected: (node as HTMLOptionElement).selected,
          hidden: (node as HTMLOptionElement).hidden,
        })),
      );
      assert.equal(ambChoices.find((choice) => choice.value === "")?.label, "Client only", "the empty choice is Client only");
      assert.equal(ambChoices.find((choice) => choice.value === "")?.selected, true, "Client only is selected");
      const ambOffered = ambChoices.filter((choice) => choice.value !== "" && !choice.hidden).map((choice) => choice.label).sort();
      assert.deepEqual(ambOffered, ["Annual Advisory Retainer", "Spring Planning Review"], "both eligible engagements are offered");
      assert.match(await amb.innerText(), /Choose an engagement for Northwind Advisory\./u, "the existing choice message is shown");
      // Choosing an engagement resolves its dependent project choices.
      await amb.getByRole("combobox", { name: "Engagement" }).selectOption({ label: "Spring Planning Review" });
      const ambProjects = await amb.getByRole("combobox", { name: "Project" }).locator("option").evaluateAll((nodes) =>
        nodes
          .map((node) => ({ value: (node as HTMLOptionElement).value, label: (node.textContent ?? "").trim(), hidden: (node as HTMLOptionElement).hidden }))
          .filter((choice) => choice.value !== "" && !choice.hidden)
          .map((choice) => choice.label),
      );
      assert.deepEqual(ambProjects, ["Website Refresh"], "the chosen engagement offers its own project");
      await amb.getByRole("combobox", { name: "Project" }).selectOption({ label: "Website Refresh" });
      assert.equal(await amb.getByRole("combobox", { name: "Project" }).inputValue(), "project-1", "the project stays chosen");
      await page.keyboard.press("Escape");

      // The generic dialog leaves the client unselected and carries no warning.
      await page.locator('[data-start-timer-trigger="gen"]').click();
      const gen = page.locator("#gen-start");
      assert.equal(await gen.isVisible(), true, "the generic dialog opens");
      assert.equal(await gen.getByRole("combobox", { name: "Client", exact: true }).inputValue(), "", "no placement leaves the client unselected");
      assert.equal(await gen.getByRole("combobox", { name: "Engagement" }).inputValue(), "", "and the engagement unselected");
      assert.equal(await gen.locator('input[name="startedAt"]').inputValue(), "", "an empty startedAt expects no running session");
      assert.equal(await gen.locator("[data-replacement-warning]").count(), 0, "no session, no replacement warning");
      await page.keyboard.press("Escape");

      // A preselected engagement resolves its stored client.
      await page.locator('[data-start-timer-trigger="eng"]').click();
      const eng = page.locator("#eng-start");
      assert.equal(await eng.isVisible(), true, "the engagement dialog opens");
      assert.equal(await eng.getByRole("combobox", { name: "Client", exact: true }).inputValue(), "client-2", "the engagement resolves its stored client");
      assert.equal(await eng.getByRole("combobox", { name: "Engagement" }).inputValue(), "engagement-2", "the engagement stays selected");
      await page.keyboard.press("Escape");

      // The note is found by its exact associated visible label.
      await page.locator('[data-start-timer-trigger="note"]').click();
      const noteDialog = page.locator("#note-start");
      assert.equal(await noteDialog.isVisible(), true, "the note dialog opens");
      const noteField = noteDialog.getByLabel("Note (optional)", { exact: true });
      assert.equal(await noteField.count(), 1, "the note has one visible associated label");
      assert.equal(await noteField.isVisible(), true, "the note field is visible");
      assert.equal(await noteField.getAttribute("placeholder"), "What are you working on?", "the existing placeholder stays");
      assert.equal(await noteField.inputValue(), "Draft <script>", "the submitted value is restored once and decoded");
      await noteField.fill("Edited note");
      assert.equal(await noteField.inputValue(), "Edited note", "the note is editable");
      await noteField.fill("");
      assert.equal(await noteField.inputValue(), "", "the note can be cleared");
      assert.equal(await noteField.evaluate((input) => (input as HTMLInputElement).validity.valid), true, "an empty note is valid");
      const fields = await noteDialog.locator("form").evaluate((form) =>
        Object.fromEntries(new FormData(form as HTMLFormElement).entries()),
      );
      assert.equal(fields["note"], "", "the empty note still travels in the FormData");
      assert.deepEqual(
        Object.keys(fields).sort(),
        ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"],
        "the six submitted timer-start fields stay",
      );
      await page.keyboard.press("Escape");
    });
  });
});

describe("time settings and idle preview", () => {
  it("D1: escapes a quote in the instance prefix when associating an error, leaving one aria-describedby and no injected attribute", async () => {
    const snapshot = (await freshStore()).snapshot();
    const prefix = 'qa" data-probe="1';
    const rendered = renderTimeSettingsDialog({
      snapshot,
      now: NOW,
      prefix,
      errors: [{ field: "weekly_target_hours", message: "Enter at least 1." }],
    });
    const page = new Page(rendered);
    const controls = page.having("data-field", "weekly_target_hours");
    assert.equal(controls.length, 1, "the weekly target control is rendered once");
    const control = controls[0]!;
    assert.ok(
      control.outer.includes('aria-describedby="qa&quot; data-probe=&quot;1-weekly_target_hours-error"'),
      "the raw description escapes the supplied quote inside one attribute value",
    );
    assert.equal(
      control.attrs.filter((entry) => entry.name === "aria-describedby").length,
      1,
      "the control carries exactly one aria-describedby",
    );
    assert.equal(
      control.attrs.filter((entry) => entry.name === "data-probe").length,
      0,
      "the supplied quote never introduces a data-probe attribute",
    );
    assert.equal(
      control.outer.includes('data-probe="'),
      false,
      "the only data-probe text is the escaped entity spelling inside the identifier",
    );
    assert.equal(
      attrOf(control, "aria-describedby"),
      'qa" data-probe="1-weekly_target_hours-error',
      "the decoded description is the single identifier with the quote kept",
    );
    assert.equal(attrOf(control, "aria-invalid"), "true", "the invalid control is marked invalid");
    const errors = page.having("data-field-error", "weekly_target_hours");
    assert.equal(errors.length, 1, "the message element is rendered once");
    assert.ok(
      errors[0]!.outer.includes('id="qa&quot; data-probe=&quot;1-weekly_target_hours-error"'),
      "the error element's id escapes the same identifier exactly once",
    );
    assert.equal(attrOf(errors[0], "id"), 'qa" data-probe="1-weekly_target_hours-error');
    assert.equal(visibleText(errors[0]), "Enter at least 1.", "the visible error reads as supplied");
    assert.equal(
      page.byId(attrOf(control, "aria-describedby")),
      errors[0],
      "the control's decoded description resolves to its own error element",
    );
  });

  it("D2: escapes the shared help and error identifiers of a rate bound exactly once, in order, and resolves them to their targets", async () => {
    const snapshot = (await freshStore()).snapshot();
    const prefix = `qa&<>"'`;
    const encoded = "qa&amp;&lt;&gt;&quot;&#39;";
    const rendered = renderTimeSettingsDialog({
      snapshot,
      now: NOW,
      prefix,
      errors: [{ field: "lowest_hourly_rate", message: "Review the rate." }],
    });
    const page = new Page(rendered);
    const controls = page.having("data-field", "lowest_hourly_rate");
    assert.equal(controls.length, 1, "the lowest hourly rate control is rendered once");
    const control = controls[0]!;
    assert.ok(
      control.outer.includes(`aria-describedby="${encoded}-rate-help ${encoded}-lowest_hourly_rate-error"`),
      "the raw description escapes both identifiers exactly once in help-then-error order",
    );
    assert.equal(
      control.attrs.filter((entry) => entry.name === "aria-describedby").length,
      1,
      "the control carries exactly one aria-describedby",
    );
    assert.equal(attrOf(control, "aria-invalid"), "true", "the lowest rate control is marked invalid");
    const references = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
    assert.deepEqual(
      references,
      [`${prefix}-rate-help`, `${prefix}-lowest_hourly_rate-error`],
      "the decoded description names the shared help and then the field error",
    );
    const help = page.byId(references[0]!);
    const error = page.byId(references[1]!);
    assert.equal(attrOf(help, "data-rate-bounds-help"), "", "the first reference resolves to an element marked as the help");
    assert.equal(help !== undefined && attrOf(help, "data-rate-bounds-help") !== null, true);
    assert.ok(visibleText(help).includes("$10,000.00"), "the shared help names the absolute maximum");
    assert.ok(visibleText(help).includes("$0.00"), "the shared help names zero for unpaid work");
    assert.equal(attrOf(error, "data-field-error"), "lowest_hourly_rate", "the second reference resolves to the field's own error element");
    assert.equal(visibleText(error), "Review the rate.", "the visible error reads as supplied");
    assert.ok(
      error !== undefined && error.outer.includes(`id="${encoded}-lowest_hourly_rate-error"`),
      "the error element's id escapes the same identifier exactly once",
    );
  });

  it("D3: fresh settings show 25, 90 and an empty prefix, and the preview opens three choices whose dismissals leave settings and a running timer unchanged", async () => {
    const store = await freshStore();
    await store.createClient({ name: "Northwind Advisory" });
    await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100 });
    await store.startTimer({ clientId: "client-1", engagementId: "engagement-1", kind: "research" });
    const snapshot = store.snapshot();
    const before = JSON.stringify(snapshot);
    const input: TimeComponentsInput = { snapshot, now: NOW, prefix: "set" };
    const rendered = renderPage(
      "Time",
      `${timeSettingsTrigger("set")}${renderTimeSettingsDialog(input)}`,
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      const { requests } = await openPage(page, rendered);
      await page.locator('[data-time-settings-trigger="set"]').click();
      const dialog = page.locator("#set-settings");
      assert.equal(await dialog.isVisible(), true, "the trigger opens the settings dialog");
      assert.equal(await dialog.locator('[data-field="weekly_target_hours"]').inputValue(), "25");
      assert.equal(await dialog.locator('[data-field="idle_prompt_minutes"]').inputValue(), "90");
      assert.equal(await dialog.locator('[data-field="invoice_prefix"]').inputValue(), "");
      assert.equal(
        await dialog.locator("[data-invoice-example]").evaluate((element) =>
          Array.from(element.childNodes)
            .map((node) => (node.nodeType === Node.TEXT_NODE ? node.textContent ?? "" : (node as HTMLElement).tagName === "INPUT" ? (node as HTMLInputElement).value : node.textContent ?? ""))
            .join("")
            .replace(/\s+/gu, " ")
            .trim(),
        ),
        "Example invoice number — -12",
        "the example reflects the empty prefix",
      );
      assert.equal(await dialog.locator("[data-invoice-example-suffix]").innerText(), "-12", "the suffix is the reference's fixed -12");
      const fieldNames = await dialog.locator("form").evaluate((form) =>
        Array.from(new FormData(form as HTMLFormElement).keys()).sort(),
      );
      assert.deepEqual(fieldNames, [
        "highest_hourly_rate",
        "idle_prompt_minutes",
        "invoice_prefix",
        "lowest_hourly_rate",
        "weekly_target_hours",
      ]);
      // The two optional rate bounds sit after Invoice prefix and before the
      // idle-prompt preview, show empty when no limit is stored, and each show a
      // visible dollar sign and a decimal keypad.
      assert.equal(await dialog.locator('[data-field="lowest_hourly_rate"]').inputValue(), "");
      assert.equal(await dialog.locator('[data-field="highest_hourly_rate"]').inputValue(), "");
      const boundOrder = await dialog.locator("form").evaluate((form) => {
        const names = Array.from(form.querySelectorAll("[data-field]"))
          .map((element) => (element as HTMLElement).dataset.field ?? "");
        return names.filter((name) => name.endsWith("_hourly_rate") || name === "invoice_prefix");
      });
      assert.deepEqual(boundOrder, ["invoice_prefix", "lowest_hourly_rate", "highest_hourly_rate"]);
      const labels = await dialog.locator("label").allInnerTexts();
      assert.ok(
        labels.includes("Lowest hourly rate") && labels.includes("Highest hourly rate"),
        "both rate bounds carry their accessible labels",
      );
      for (const name of ["lowest_hourly_rate", "highest_hourly_rate"]) {
        assert.equal(
          await dialog.locator(`[data-field="${name}"]`).getAttribute("type"),
          "text",
          `${name} is a text control so a malformed submission survives`,
        );
        assert.equal(await dialog.locator(`[data-field="${name}"]`).getAttribute("inputmode"), "decimal");
        const indications = await dialog
          .locator(`[data-field="${name}"]`)
          .evaluate((input) => {
            const wrapper = input.parentElement;
            return wrapper === null ? "" : wrapper.textContent ?? "";
          });
        assert.ok(indications.includes("$"), `${name} shows a visible dollar indication`);
        const help = await dialog.locator(`[data-field="${name}"]`).evaluate((input) => {
          const tokens = (input.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((t) => t !== "");
          return tokens.map((token) => document.getElementById(token)?.textContent ?? "").join(" ");
        });
        assert.ok(help.includes("$10,000.00"), `${name} help names the absolute maximum`);
        assert.ok(help.includes("$0.00"), `${name} help names zero for unpaid work`);
        assert.ok(help.includes("empty"), `${name} help explains removing that limit`);
      }
      const previewTrigger = dialog.locator("[data-idle-preview-trigger]");
      assert.equal(await previewTrigger.isVisible(), true, "Preview idle prompt stays reachable");
      assert.equal(await dialog.locator("form").getAttribute("action"), "/time/settings");
      assert.equal(await dialog.getByRole("button", { name: "Save settings" }).isVisible(), true);
      assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isVisible(), true);
      assert.equal(await dialog.locator('[data-field="weekly_target_hours"]').getAttribute("min"), "1");
      assert.equal(await dialog.locator('[data-field="weekly_target_hours"]').getAttribute("step"), "any");
      assert.equal(await dialog.locator('[data-field="idle_prompt_minutes"]').getAttribute("min"), "1");
      assert.equal(await dialog.locator('[data-field="idle_prompt_minutes"]').getAttribute("step"), "1");
      await dialog.locator('[data-field="invoice_prefix"]').fill("DEMO");
      assert.equal(await dialog.locator('[data-field="invoice_prefix"]').inputValue(), "DEMO");
      assert.equal(
        await dialog.locator("[data-invoice-example]").evaluate((element) =>
          Array.from(element.childNodes)
            .map((node) => (node.nodeType === Node.TEXT_NODE ? node.textContent ?? "" : (node as HTMLElement).tagName === "INPUT" ? (node as HTMLInputElement).value : node.textContent ?? ""))
            .join("")
            .replace(/\s+/gu, " ")
            .trim(),
        ),
        "Example invoice number — DEMO-12",
        "the example follows typing without a script",
      );
      await dialog.getByRole("button", { name: "Preview idle prompt" }).click();
      const preview = page.locator("#set-idle");
      assert.equal(await preview.isVisible(), true, "Preview idle prompt opens the example");
      const text = await preview.innerText();
      assert.ok(text.includes("Still on this?"), "the example title is shown");
      assert.ok(text.includes("You’ve been idle for 90 minutes."), "the configured idle interval is shown");
      const choices = await preview.locator("[data-idle-choice]").allInnerTexts();
      assert.deepEqual(choices, ["Keep going", "Stop now", "Stop at the time I went idle"]);
      assert.equal(await preview.locator("form").count(), 0, "the preview holds no POST form");
      for (const choice of ["keep-going", "stop-now", "stop-idle"]) {
        await showPopover(page, "set-idle");
        assert.equal(await preview.isVisible(), true, `${choice} preview opens`);
        await preview.locator(`[data-idle-choice="${choice}"]`).click();
        assert.equal(await preview.isVisible(), false, `${choice} dismisses the example`);
      }
      await showPopover(page, "set-idle");
      await preview.getByRole("button", { name: "Close" }).click();
      assert.equal(await preview.isVisible(), false, "Close dismisses the example");
      assert.equal(requests.length, 0, "no write request was issued");
    });
    assert.equal(JSON.stringify(store.snapshot()), before, "the snapshot, settings and running timer are unchanged");
    assert.equal(store.snapshot().runningTimer?.startedAt, snapshot.runningTimer?.startedAt);
  });

  it("restores stored settings and submitted values, escapes an injection attempt, and validates the settings form names only", async () => {
    const store = await freshStore();
    await store.updateTimeSettings({
      weekly_target_hours: 30,
      idle_prompt_minutes: 45,
      invoice_prefix: "DEMO",
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    });
    const stored = renderTimeSettingsDialog({ snapshot: store.snapshot(), now: NOW, prefix: "stored" });
    assert.match(stored, /name="weekly_target_hours" value="30"/u);
    assert.match(stored, /name="idle_prompt_minutes" value="45"/u);
    assert.match(stored, /name="invoice_prefix" value="DEMO"/u);
    assert.match(stored, /name="lowest_hourly_rate"[^>]*value="50\.00"/u, "a stored bound shows two decimal places");
    assert.match(stored, /name="highest_hourly_rate"[^>]*value="150\.00"/u);
    const zeroStore = await freshStore();
    await zeroStore.updateTimeSettings({ lowest_hourly_rate: 0, highest_hourly_rate: 150 });
    const zeroed = renderTimeSettingsDialog({ snapshot: zeroStore.snapshot(), now: NOW, prefix: "zero" });
    assert.match(zeroed, /name="lowest_hourly_rate"[^>]*value="0\.00"/u, "a stored zero bound shows 0.00");
    assert.match(zeroed, /name="highest_hourly_rate"[^>]*value="150\.00"/u);
    const overridden = renderTimeSettingsDialog({
      snapshot: store.snapshot(),
      now: NOW,
      prefix: "over",
      values: { lowest_hourly_rate: " 160.0 ", highest_hourly_rate: "" },
    });
    assert.match(overridden, /name="lowest_hourly_rate"[^>]*value=" 160\.0 "/u, "submitted text wins over the stored amount");
    assert.match(overridden, /name="highest_hourly_rate"[^>]*value=""/u, "a submitted blank overrides the stored amount");
    assert.match(stored, /data-invoice-example>Example invoice number — <input[^>]*value="DEMO"[^>]*><span data-invoice-example-suffix>-12<\/span>/u, "the stored prefix is the editable part of the example");
    const restored = renderTimeSettingsDialog({
      snapshot: store.snapshot(),
      now: NOW,
      prefix: "restored",
      values: { weekly_target_hours: "0.5", idle_prompt_minutes: "0", invoice_prefix: '"><script>x</script>' },
      errors: [{ field: "weekly_target_hours", message: "weekly_target_hours must be a number of at least 1." }],
    });
    assert.match(restored, /name="weekly_target_hours"[^>]*value="0\.5"/u, "submitted values are restored");
    assert.ok(!restored.includes("<script>"), "a submitted prefix is escaped, never markup");
    assert.match(restored, /data-field-error="weekly_target_hours"/u, "the field error is associated");
    assert.match(restored, /aria-invalid="true"/u);
    assert.match(restored, /min="1"/u, "decimals of at least one are allowed for target");
    assert.match(restored, /step="1" inputmode="numeric"/u, "whole minutes for the idle interval");
  });
});

describe("weekly panel reflow", () => {
  it("stacks without sideways overflow at 390 px and keeps all seven days, the meter and the triggers reachable", async () => {
    const { snapshot } = await seeded();
    const rendered = renderPage(
      "Time",
      renderWeeklyPanel({ snapshot, now: NOW, prefix: "narrow" }, "home") +
        startTimerTrigger("narrow") +
        timeSettingsTrigger("narrow") +
        renderStartTimerDialog({ snapshot, now: NOW, prefix: "narrow" }, { projectId: "project-1" }) +
        renderTimeSettingsDialog({ snapshot, now: NOW, prefix: "narrow" }),
      layout(snapshot),
    );
    await withDetachedPage({ width: 390, theme: "light" }, async (page) => {
      await openPage(page, rendered);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `the page does not scroll sideways (overflow ${overflow})`);
      const panel = page.locator('[data-week-panel="home"]');
      const box = await panel.boundingBox();
      assert.ok(box !== null && box.width <= 390, "the panel fits the narrow viewport");
      assert.equal(await panel.locator("[data-day]").count(), 7);
      assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).isVisible(), true);
      const widths = await panel.locator("[data-day-bar]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).offsetWidth));
      assert.ok(widths.every((width) => width > 0), "every bar keeps a positive width");
      const times = await panel.locator("[data-day] time").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).offsetWidth));
      assert.ok(times.every((width) => width > 0), "every weekday name stays visible");
      await page.locator('[data-start-timer-trigger="narrow"]').click();
      assert.equal(await page.locator("#narrow-start").isVisible(), true, "the Start timer trigger is reachable on a narrow screen");
    });
  });

  it("scales each day's bar against the common drawing area, anchors empty days above subdued marks and keeps the sample order at 1366 and 390 px in both modes", async () => {
    const { snapshot } = await seeded();
    for (const mode of MODES) {
      const rendered = renderPage(
        "Time",
        renderWeeklyPanel({ snapshot, now: FRIDAY, prefix: `scale-${mode}` }, mode),
        layout(snapshot),
      );
      for (const viewport of VIEWPORTS) {
        const where = `scale ${mode} ${viewport.width}px ${viewport.theme}`;
        await withDetachedPage(viewport, async (page) => {
          await openPage(page, rendered);
          const panel = page.locator(`[data-week-panel="${mode}"]`);
          const reading = await readWeek(page, mode);
          assertWeekGeometry(reading, SAMPLE_HOURS, where);
          const byDate = new Map(reading.days.map((day) => [day.date, day]));
          const monday = byDate.get("2026-12-14")!;
          const friday = byDate.get("2026-12-18")!;
          assert.equal(friday.current, true, `${where}: Friday is current`);
          assert.ok(
            computedContrast(friday.barColour, reading.surface) !== computedContrast(monday.barColour, reading.surface) ||
              !sameComputedColor(friday.barColour, monday.barColour),
            `${where}: the current day keeps its own accent bar`,
          );
          const tallest = reading.days.slice(0, 5).reduce((a, b) => (a.barHeight >= b.barHeight ? a : b));
          assert.equal(tallest.date, "2026-12-17", `${where}: Thursday is the tallest bar`);
          assert.ok(
            Math.abs(tallest.barHeight - tallest.plotHeight) <= 2,
            `${where}: the largest day fills the drawing area (${tallest.barHeight}px of ${tallest.plotHeight}px)`,
          );
          for (const day of reading.days.filter((entry) => entry.zero)) {
            assert.ok(day.barTop >= day.valueBottom - 0.5, `${where} ${day.date}: the zero label sits above its mark`);
            assert.ok(day.barTop - day.valueBottom <= 6, `${where} ${day.date}: the zero label is close to its mark`);
          }
          assert.equal(await panel.locator("[data-day]").count(), 7, `${where}: seven days`);
        });
      }
    }
  });
});

describe("timer rate inset", () => {
  async function birch(): Promise<Store> {
    const store = await freshStore();
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    await store.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "none" });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 80, roundingRule: "none" });
    return store;
  }

  it("D1 server-renders the client rate, follows an engagement change, and treats zero, unpriced and unresolved distinctly", async () => {
    const store = await birch();
    await store.createClient({ name: "Plain Co" });
    await store.createEngagement({ clientId: "client-2", name: "Free Work", hourlyRate: 0, roundingRule: "none" });
    const live = store.snapshot();
    const survey = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "srv" }, { engagementId: "engagement-1" });
    assert.ok(survey.includes("Client rate"), "preselected Survey explains the client rate on the server");
    assert.ok(survey.includes("$120.00"));
    assert.ok(survey.includes(" per hour"));
    const build = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "srvb" }, { engagementId: "engagement-2" });
    assert.ok(build.includes("Engagement rate") && build.includes("$80.00"));
    const zero = renderStartTimerDialog({ snapshot: live, now: NOW, prefix: "srvz" }, { engagementId: "engagement-3" });
    assert.ok(zero.includes("Engagement rate") && zero.includes("$0.00"), "a zero rate is a price, not unpriced");
    await store.createClient({ name: "No Rate Co" });
    await store.createEngagement({ clientId: "client-3", name: "Unpriced" });
    const unpriced = renderStartTimerDialog({ snapshot: store.snapshot(), now: NOW, prefix: "srvo" }, { engagementId: "engagement-4" });
    assert.ok(unpriced.includes("No rate set"), "an unpriced compatible engagement says No rate set");
    const unresolved = renderStartTimerDialog({ snapshot: store.snapshot(), now: NOW, prefix: "srva" }, { clientId: "client-1" });
    assert.match(unresolved, /data-timer-rate="unresolved"/u, "an ambiguous client clears the price");
    assert.equal(unresolved.includes("$120.00"), false, "no stale price is rendered for an ambiguous client");

    const rendered = renderPage(
      "Time",
      `${startTimerTrigger("inset")}${renderStartTimerDialog({ snapshot: store.snapshot(), now: NOW, prefix: "inset" })}`,
      layout(store.snapshot()),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openPage(page, rendered);
      await page.locator('[data-start-timer-trigger="inset"]').click();
      const dialog = page.locator("#inset-start");
      const rate = dialog.locator("[data-timer-rate]");
      await dialog.locator('[data-placement-select="client"]').selectOption("client-1");
      const unresolvedText = (await rate.innerText()).replace(/\s+/gu, " ").trim();
      assert.equal(unresolvedText, "", "an unresolved ambiguous choice clears the price rather than repeating the prompt");
      assert.equal(await dialog.locator("[data-placement-prerequisite]").innerText(), "Choose an engagement for Birch Studio.");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.match((await rate.innerText()).replace(/\s+/gu, " ").trim(), /^Client rate \$120\.00 per hour$/u, "survey inherits the client rate");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.match((await rate.innerText()).replace(/\s+/gu, " ").trim(), /^Engagement rate \$80\.00 per hour$/u, "build prices itself");
      await dialog.locator('[data-placement-select="client"]').selectOption("client-3");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-4");
      assert.match((await rate.innerText()).replace(/\s+/gu, " ").trim(), /^No rate set$/u, "unpriced compatible engagement");
      await dialog.locator('[data-placement-select="client"]').selectOption("client-2");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-3");
      assert.match((await rate.innerText()).replace(/\s+/gu, " ").trim(), /^Engagement rate \$0\.00 per hour$/u, "zero stays numeric");
      const fields = await dialog.locator("form").evaluate((form) => Array.from(new FormData(form as HTMLFormElement).keys()).sort());
      assert.deepEqual(fields, ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"], "the inset submits no rate");
    });
  });
});
