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
        valueBottom: hours?.getBoundingClientRect().bottom ?? 0,
        labelTop: label?.getBoundingClientRect().top ?? 0,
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

  it("D2/D3: the registered Time panel sits below the heading actions and above the ledger, keeping its own label and shortcuts", async () => {
    const clock = { now: () => FRIDAY };
    const { store, base } = await startApp(clock);
    await sampleSeed(store);
    await browserFixture.withPage({ origin: base, path: "/time" }, { width: 1366, theme: "light" }, async (page) => {
      assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Time", "Time's heading");
      for (const name of ["Settings", "Start timer", "Log time"]) {
        assert.equal(await page.getByRole("button", { name }).or(page.getByRole("link", { name })).first().isVisible(), true, `${name} is visible in Time's header`);
      }
      assert.equal(await page.getByRole("link", { name: "Log time" }).first().getAttribute("href"), "/new/time-entry", "Log time opens /new/time-entry");
      const panel = page.locator('[data-week-panel="time"]');
      assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, "Time labels Confirmed hours");
      assert.equal(await panel.getByText("Time this week", { exact: true }).isVisible(), true, "the clock heading");
      assert.equal(await panel.locator("[data-week-range]").innerText(), "14\u201320 Dec", "the week range");
      const links = await panel.locator("[data-week-link]").evaluateAll((nodes) =>
        nodes.map((node) => [node.getAttribute("data-week-link"), node.getAttribute("href")]),
      );
      assert.deepEqual(links, [
        ["drafts", "/time#drafts"],
        ["unbilled", "/time#unbilled"],
        ["invoice-preview", "/time/invoice-memo"],
      ], "Time keeps its three shortcuts and no Home actions");
      assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", "the sample total");
      assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", "the sample billable hours");
      assert.equal(await panel.getByRole("meter", { name: "Hours this week" }).getAttribute("aria-valuenow"), "80", "an 80% meter");
      const placed = await page.evaluate(() => {
        const actions = document.querySelector("[data-ledger-actions]");
        const panelNode = document.querySelector('[data-week-panel="time"]');
        const ledger = document.querySelector("[data-ledger]");
        const precedes = (a: Element | null, b: Element | null): boolean =>
          a !== null && b !== null && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        return {
          afterActions: precedes(actions, panelNode),
          beforeLedger: precedes(panelNode, ledger),
          hasDrafts: document.querySelector('[data-ledger-drafts="time"]') !== null,
        };
      });
      assert.equal(placed.afterActions, true, "the weekly panel follows the heading actions");
      assert.equal(placed.beforeLedger, true, "the weekly panel precedes the ledger");
      assert.equal(placed.hasDrafts, true, "the drafts column stays registered");
    });
  });

  it("D2: at 390 px the panel presents header, metrics, one seven-day row and stacked shortcuts in order, and fits the viewport", async () => {
    for (const route of ROUTES) {
      const where = `phone ${route.path}`;
      const clock = { now: () => FRIDAY };
      const { store, base } = await startApp(clock);
      await sampleSeed(store);
      await browserFixture.withPage({ origin: base, path: route.path }, { width: 390, theme: "dark" }, async (page) => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(overflow <= 1, `${where}: the page does not scroll sideways (overflow ${overflow})`);
        const panel = page.locator(`[data-week-panel="${route.mode}"]`);
        const box = await panel.boundingBox();
        assert.ok(box !== null && box.x >= -1 && box.x + box.width <= 391, `${where}: the panel fits the viewport`);
        const metrics = await panel.evaluate((root, mode) => {
          const rect = (selector: string) => {
            const node = root.querySelector(selector);
            return node === null ? null : (node.getBoundingClientRect().toJSON() as { left: number; right: number; top: number; bottom: number; width: number; height: number });
          };
          const of = (selector: string) => Array.from(root.querySelectorAll(selector)).map((node) => node.getBoundingClientRect().toJSON() as { top: number; bottom: number; left: number; right: number; width: number; height: number });
          return {
            heading: rect("h2"),
            range: rect("[data-week-range]"),
            actions: rect(mode === "home" ? "[data-week-actions]" : "[data-week-confirmed]"),
            metrics: rect(".tw-metrics"),
            meter: rect('[role="meter"]'),
            days: rect("ol[aria-label='Total hours by day']"),
            shortcuts: of("[data-week-link]"),
          };
        }, route.mode);
        assert.ok(metrics.heading !== null && metrics.range !== null, `${where}: heading and range are present`);
        assert.ok(metrics.heading!.top < metrics.range!.top + 1, `${where}: the range sits below the heading`);
        assert.ok(metrics.actions !== null, `${where}: the page-specific action or label is present`);
        assert.ok(metrics.actions!.left >= metrics.heading!.left, `${where}: the action sits in the second column`);
        assert.ok(Math.abs(metrics.actions!.top - metrics.heading!.top) <= metrics.heading!.height + metrics.range!.height, `${where}: the action aligns with the heading and range`);
        assert.ok(
          metrics.metrics !== null && metrics.meter !== null &&
            metrics.meter!.top >= metrics.metrics!.top - 1 && metrics.meter!.bottom <= metrics.metrics!.bottom + 1,
          `${where}: the meter sits within the metrics block`,
        );
        assert.ok(metrics.days !== null && metrics.days!.top >= metrics.metrics!.bottom - 1, `${where}: the seven-day row follows the metrics`);
        assert.equal(metrics.shortcuts.length, route.mode === "home" ? 5 : 3, `${where}: the shortcuts are present`);
        const stacked = metrics.shortcuts.slice(-3);
        assert.ok(stacked.every((item) => item.top >= metrics.days!.bottom - 1), `${where}: the shortcuts follow the chart`);
        assert.ok(stacked[0]!.top < stacked[1]!.top && stacked[1]!.top < stacked[2]!.top, `${where}: the three shortcuts are stacked`);
        assert.ok(stacked.every((item, index) => index === 0 || Math.abs(item.left - stacked[0]!.left) <= 1), `${where}: the stacked shortcuts share a left edge`);
        assert.ok(stacked.every((item, index) => index === 0 || item.top >= stacked[index - 1]!.bottom - 1), `${where}: the shortcuts do not overlap`);
        for (const item of stacked) {
          assert.ok(item.right <= 391 && item.left >= -1, `${where}: every shortcut stays inside the viewport`);
        }
      });
    }
  });

  it("D2: at 1366 px the metrics, chart and shortcuts occupy three adjacent columns", async () => {
    for (const route of ROUTES) {
      const where = `desktop ${route.path}`;
      const clock = { now: () => FRIDAY };
      const { store, base } = await startApp(clock);
      await sampleSeed(store);
      await browserFixture.withPage({ origin: base, path: route.path }, { width: 1366, theme: "light" }, async (page) => {
        const panel = page.locator(`[data-week-panel="${route.mode}"]`);
        const columns = await panel.evaluate((root) => {
          const box = (selector: string) => {
            const node = root.querySelector(selector);
            const rect = node?.getBoundingClientRect();
            return rect === undefined ? null : { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          };
          return {
            metrics: box(".tw-metrics"),
            chart: box("ol"),
            shortcuts: box(".tw-review"),
          };
        });
        assert.ok(columns.metrics !== null && columns.chart !== null && columns.shortcuts !== null, `${where}: metrics, chart and shortcuts are drawn`);
        const acceptableGap = 40;
        const metricsRight = columns.metrics!.right;
        const chartLeft = columns.chart!.left;
        const chartRight = columns.chart!.right;
        const shortcutsLeft = columns.shortcuts!.left;
        assert.ok(
          chartLeft >= metricsRight - 1 && chartLeft - metricsRight <= acceptableGap,
          `${where}: the chart sits beside the metrics (gap ${(chartLeft - metricsRight).toFixed(1)}px)`,
        );
        assert.ok(
          shortcutsLeft >= chartRight - 1 && shortcutsLeft - chartRight <= acceptableGap,
          `${where}: the shortcuts sit beside the chart (gap ${(shortcutsLeft - chartRight).toFixed(1)}px)`,
        );
        assert.ok(
          Math.abs(columns.chart!.top - columns.metrics!.top) < 120 &&
            Math.abs(columns.shortcuts!.top - columns.metrics!.top) < 120,
          `${where}: the three columns start alongside each other`,
        );
        const box = await panel.boundingBox();
        assert.ok(box !== null && box.x + box.width <= 1366, `${where}: the panel fits the viewport`);
      });
    }
  });
});
