/**
 * Registered-server regressions for the weekly chart after entries reach the
 * week through the real Log time form: a refused and corrected submission
 * with JavaScript disabled, a retried unchanged form and a reselected date,
 * each read from the registered Home and Time panels beside the ledger.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { BrowserContext, Locator } from "playwright-core";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import {
  VIEWPORT_HEIGHT,
  computedContrast,
  computedStyle,
  isPaintedColor,
  launchChromium,
  sameComputedColor,
  type BrowserPage,
  type Theme,
} from "./browser-styles.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "weekly-chart-submissions-"));
  roots.push(dir);
  return dir;
}

interface Clock {
  readonly now: () => Date;
}

/** One fresh store and registered server on port 0 over the same local Friday clock. */
async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const routes: Routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

/** The local Friday clock of the goal: 18 December 2026, 10:00 server-local. */
const FRIDAY = new Date(2026, 11, 18, 10, 0);
const CLOCK: Clock = { now: () => FRIDAY };

const WEEK_DATES = [
  "2026-12-14",
  "2026-12-15",
  "2026-12-16",
  "2026-12-17",
  "2026-12-18",
  "2026-12-19",
  "2026-12-20",
];
const TODAY = "2026-12-18";
const MONDAY_ENTRY_HOURS = 2;

/** Seed the example setup: one client, one engagement, 25 h target, one Monday entry. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.updateTimeSettings({ weekly_target_hours: 25 });
  await store.createTimeEntry({
    clientId: "client-1",
    engagementId: "engagement-1",
    date: "2026-12-14",
    minutes: 120,
    kind: "prep",
    type: "billable",
    state: "confirmed",
    source: "manual",
    description: "Monday preparation",
  });
}

function timeEntries(store: Store): readonly {
  readonly id: string;
  readonly date: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly minutes: number;
  readonly kind: string;
  readonly type?: string;
  readonly description: string;
  readonly state: string;
}[] {
  return store.snapshot().timeEntries ?? [];
}

/** What one registered weekly panel shows, measured through its own hooks. */
interface DayReading {
  readonly date: string;
  readonly value: string;
  readonly weekday: string;
  readonly current: boolean;
  readonly zero: boolean;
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

interface PanelReading {
  readonly surface: string;
  readonly total: string;
  readonly days: readonly DayReading[];
}

/** Settle fonts and two frames, bounded so a scriptless document still resolves. */
async function settleLayout(view: BrowserPage): Promise<void> {
  const settling = view.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settling.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 200);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

/** Open one registered page and wait for its weekly panel to be laid out. */
async function openPanel(page: BrowserPage, base: string, mode: "home" | "time"): Promise<Locator> {
  const path = mode === "home" ? "/" : "/time";
  await page.goto(new URL(path, base).href, { waitUntil: "load" });
  const panel = page.locator(`[data-week-panel="${mode}"]`);
  assert.equal(await panel.count(), 1, `${mode}: one weekly panel is registered`);
  await panel.waitFor({ state: "visible" });
  await settleLayout(page);
  return panel;
}

/** Read the panel's surface, header total and seven measured day columns. */
async function readRegisteredPanel(page: BrowserPage, base: string, mode: "home" | "time"): Promise<PanelReading> {
  const panel = await openPanel(page, base, mode);
  const surface = (await computedStyle(panel, ["background-color"]))["background-color"] ?? "";
  const total = (await panel.locator("[data-week-total]").first().innerText()).trim();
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
  return { surface, total, days };
}

/**
 * Check one registered panel's confirmed week against independent hours and
 * labels: the shared baseline, the largest day's full plotting height, every
 * shorter bar against the measured tallest bar within 2 CSS pixels, the
 * current-day marker, and the subdued 2 px zero marks with their 0–6 px gap.
 */
function assertChart(
  reading: PanelReading,
  hours: readonly number[],
  values: readonly string[],
  expectedTotal: string,
  where: string,
): void {
  const { surface, days, total } = reading;
  assert.equal(days.length, 7, `${where}: seven day columns`);
  assert.deepEqual(days.map((day) => day.date), WEEK_DATES, `${where}: ordered Mon\u2013Sun dates`);
  assert.deepEqual(days.map((day) => day.value), values, `${where}: the visible daily values`);
  assert.deepEqual(
    days.map((day) => day.zero),
    hours.map((value) => value <= 0),
    `${where}: zero days are marked as such`,
  );
  assert.equal(total, expectedTotal, `${where}: the weekly total`);
  assert.deepEqual(
    days.map((day) => day.current),
    WEEK_DATES.map((date) => date === TODAY),
    `${where}: only the local Friday is current`,
  );

  const positive = days.filter((day) => !day.zero);
  const empty = days.filter((day) => day.zero);
  assert.ok(positive.length > 0, `${where}: the seeded week has a confirmed day`);
  const baseline = (positive[0] ?? empty[0] ?? days[0])!.barBottom;
  assert.ok(
    days.every((day) => Math.abs(day.barBottom - baseline) <= 1),
    `${where}: every bar and zero mark ends on one baseline`,
  );

  const plotting = Math.max(...positive.map((day) => day.plotHeight));
  assert.ok(plotting > 8, `${where}: the plotting area is meaningful (${plotting}px)`);
  const largestHours = Math.max(...hours);
  const greatest = hours.indexOf(largestHours);
  const fullDay = days[greatest]!;
  assert.ok(
    Math.abs(fullDay.barHeight - plotting) <= 2,
    `${where} ${fullDay.date}: the largest day fills the plotting height (${fullDay.barHeight}px against ${plotting}px)`,
  );
  for (let index = 0; index < days.length; index += 1) {
    const value = hours[index]!;
    if (value <= 0) continue;
    const day = days[index]!;
    const expected = (fullDay.barHeight * value) / largestHours;
    assert.ok(
      Math.abs(day.barHeight - expected) <= 2,
      `${where} ${day.date}: a ${value} h bar is ${day.barHeight}px against the tallest ${fullDay.barHeight}px (expected ${expected.toFixed(1)}px)`,
    );
    assert.ok(day.plotWidth > 0, `${where} ${day.date}: the drawing area has width`);
    assert.ok(day.plotTop >= day.valueBottom - 0.5, `${where} ${day.date}: the plot clears the value above it`);
    assert.ok(day.plotBottom <= day.labelTop + 0.5, `${where} ${day.date}: the plot ends above the weekday label`);
  }

  for (const day of empty) {
    assert.equal(day.value, "0", `${where} ${day.date}: an empty day shows a numeric zero`);
    assert.ok(
      Math.abs(day.barHeight - 2) <= 0.5,
      `${where} ${day.date}: the empty mark is 2 px tall (${day.barHeight}px)`,
    );
    assert.ok(day.barWidth > 0, `${where} ${day.date}: the empty mark has width`);
    assert.ok(isPaintedColor(day.barColour), `${where} ${day.date}: the empty mark is painted`);
    const gap = day.barTop - day.valueBottom;
    assert.ok(
      gap >= -0.5 && gap <= 6,
      `${where} ${day.date}: the zero label sits 0\u20136 px above its mark (gap ${gap}px)`,
    );
  }
  if (empty.length > 0) {
    const firstEmpty = empty[0]!;
    assert.ok(
      empty.every((day) => sameComputedColor(day.barColour, firstEmpty.barColour)),
      `${where}: every empty mark shares one subdued colour`,
    );
    const monday = days[0]!;
    assert.equal(monday.zero, false, `${where}: Monday is confirmed`);
    assert.ok(
      computedContrast(firstEmpty.barColour, surface) < computedContrast(monday.barColour, surface),
      `${where}: empty marks read quieter against the panel than Monday's positive bar`,
    );
  }
}

/** Open one page and read both registered panels for the given final week. */
async function assertWeekPanels(
  page: BrowserPage,
  base: string,
  hours: readonly number[],
  values: readonly string[],
  expectedTotal: string,
  where: string,
): Promise<void> {
  for (const mode of ["home", "time"] as const) {
    const reading = await readRegisteredPanel(page, base, mode);
    assertChart(reading, hours, values, expectedTotal, `${where} ${mode}`);
  }
}

/** Read both registered panels and compare only the headline and daily labels. */
async function assertUnchangedWeek(
  page: BrowserPage,
  base: string,
  where: string,
): Promise<void> {
  for (const mode of ["home", "time"] as const) {
    const reading = await readRegisteredPanel(page, base, mode);
    assert.equal(reading.total, `${MONDAY_ENTRY_HOURS} h`, `${where} ${mode}: the weekly total stays 2 h`);
    assert.deepEqual(
      reading.days.map((day) => day.value),
      ["2", "0", "0", "0", "0", "0", "0"],
      `${where} ${mode}: only Monday carries confirmed hours`,
    );
  }
}

/** The one manual editor form on the page. */
function manualForm(page: BrowserPage): Locator {
  return page.locator('form[data-time-editor][data-mode="manual"]').first();
}

interface EntryFields {
  readonly date: string;
  readonly minutes: string;
  readonly description: string;
}

/**
 * Fill the fresh Log time form through its own controls: the seeded placement,
 * Prep and billable, the date, minutes and description, leaving project and
 * the rate override blank.
 */
async function fillFreshEntry(page: BrowserPage, fields: EntryFields): Promise<void> {
  const form = manualForm(page);
  await form.waitFor({ state: "visible" });
  await form.locator('[data-placement-select="client"]').selectOption("client-1");
  await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
  await form.locator('[data-field="kind"]').selectOption("prep");
  await form.locator('[data-field="type"]').selectOption("billable");
  await form.locator('[data-field="date"]').fill(fields.date);
  await form.locator('[data-field="minutes"]').fill(fields.minutes);
  await form.locator('[data-field="description"]').fill(fields.description);
  assert.equal(await form.locator('[data-placement-select="project"]').inputValue(), "", "project is left blank");
  assert.equal(await form.locator('[data-field="rate"]').inputValue(), "", "the rate override is left blank");
}

interface Submission {
  readonly status: number;
  readonly location: string;
  readonly body: string;
}

/**
 * Click the emitted Confirm entry button and return the exact POST status and
 * Location independently of the browser's follow-up navigation. The waits are
 * registered before the click, and a refused response leaves the returned
 * correction form visible for the next attempt.
 */
async function submitEntry(page: BrowserPage, base: string): Promise<Submission> {
  const target = new URL("/new/time-entry", base).href;
  const navigation = page.waitForNavigation({ waitUntil: "load" });
  navigation.catch(() => undefined);
  const response = page.waitForResponse(
    (candidate) => candidate.url() === target && candidate.request().method() === "POST",
  );
  const [reply] = await Promise.all([
    response,
    navigation,
    manualForm(page).locator('button[type="submit"][name="action"][value="confirm"]').click(),
  ]);
  const status = reply.status();
  const location = reply.headers()["location"] ?? "";
  let body = "";
  if (status === 400) {
    body = await reply.text();
    await manualForm(page).waitFor({ state: "visible" });
    await settleLayout(page);
  }
  return { status, location, body };
}

/** The one corrected manual editor a refusal serves, isolated by its mode. */
function editorScope(page: Page, mode: "manual" | "timer" | "review" = "manual"): PageElement {
  const matches = page
    .withAttr("data-time-editor")
    .filter((element) => element.tag === "form" && attrOf(element, "data-mode") === mode);
  assert.equal(matches.length, 1, `the refusal serves one ${mode} editor`);
  return matches[0]!;
}

/**
 * One control's invalid mark and the visible reason its accessible description
 * names, read by following `aria-describedby` to the singular field-error hook.
 */
function fieldAssociation(
  page: Page,
  scope: PageElement,
  field: string,
): { readonly invalid: boolean; readonly reason: string } {
  const control = page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
  assert.ok(control !== undefined, `the editor shows a ${field} control`);
  const tokens = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
  assert.ok(tokens.length > 0, `${field} carries an accessible description`);
  const targets = tokens.map((token) => page.byId(token));
  assert.ok(
    targets.every((target) => target !== undefined),
    `every ${field} description token resolves to a rendered element`,
  );
  for (const target of targets) {
    assert.equal(attrOf(target, "data-field-error"), field, `the description names the ${field} reason`);
  }
  return {
    invalid: attrOf(control, "aria-invalid") === "true",
    reason: targets.map((target) => visibleText(target)).join(" "),
  };
}

/** One field control's retained value, reading a select's selected option. */
function fieldValue(page: Page, scope: PageElement, field: string): string {
  const control = page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
  assert.ok(control !== undefined, `the editor shows a ${field} control`);
  if (control.tag === "select") {
    const selected = page
      .descendants(control)
      .find((option) => option.attrs.some((entry) => entry.name === "selected"));
    return attrOf(selected, "value");
  }
  return attrOf(control, "value");
}

/** One placement selector's retained value, read from its selected option. */
function placementValue(page: Page, scope: PageElement, key: string): string {
  const select = page
    .descendants(scope)
    .find((element) => attrOf(element, "data-placement-select") === key);
  assert.ok(select !== undefined, `the editor shows the ${key} selector`);
  const selected = page
    .descendants(select)
    .find((option) => option.attrs.some((entry) => entry.name === "selected"));
  return attrOf(selected, "value");
}

/** The values a refused correction form retained from the refused submission. */
function assertRetainedForm(
  page: Page,
  scope: PageElement,
  expected: EntryFields & { readonly rate?: string },
): void {
  assert.equal(placementValue(page, scope, "client"), "client-1", "the seeded client stays selected");
  assert.equal(placementValue(page, scope, "engagement"), "engagement-1", "the seeded engagement stays selected");
  assert.equal(placementValue(page, scope, "project"), "", "the project stays blank");
  assert.equal(fieldValue(page, scope, "date"), expected.date, "the submitted date is retained");
  assert.equal(fieldValue(page, scope, "minutes"), expected.minutes, "the submitted minutes are retained");
  assert.equal(fieldValue(page, scope, "kind"), "prep", "Prep stays selected");
  assert.equal(fieldValue(page, scope, "type"), "billable", "Billable stays selected");
  assert.equal(fieldValue(page, scope, "description"), expected.description, "the submitted description is retained");
  assert.equal(fieldValue(page, scope, "rate"), expected.rate ?? "", "the rate override stays blank");
}

function refusalForm(body: string): { readonly page: Page; readonly scope: PageElement } {
  const page = new Page(body);
  return { page, scope: editorScope(page, "manual") };
}

interface CaseBrowserOptions {
  readonly width: number;
  readonly theme: Theme;
  readonly javaScriptEnabled: boolean;
}

/**
 * Run one case against a fresh browser context of its own width, colour scheme
 * and script setting, closing the context and the launched browser whatever
 * happens inside.
 */
async function withCaseBrowser<T>(
  options: CaseBrowserOptions,
  run: (context: BrowserContext, page: BrowserPage) => Promise<T>,
): Promise<T> {
  const browser = await launchChromium();
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({
      viewport: { width: options.width, height: VIEWPORT_HEIGHT },
      colorScheme: options.theme,
      javaScriptEnabled: options.javaScriptEnabled,
    });
    const page = await context.newPage();
    return await run(context, page);
  } finally {
    if (context !== undefined) await context.close();
    await browser.close();
  }
}

/** Open the Log time page from the registered server and wait for its editor. */
async function openNewEntry(page: BrowserPage, base: string): Promise<void> {
  await page.goto(new URL("/new/time-entry", base).href, { waitUntil: "load" });
  await manualForm(page).waitFor({ state: "visible" });
}

describe("registered weekly charts after Log time submissions", () => {
  it("D1: at 390 px light with JavaScript disabled, a refused entry is corrected twice and a Planning correction makes 3 h", async () => {
    const { store, base } = await startApp(CLOCK);
    await seed(store);
    assert.equal(timeEntries(store).length, 1, "the initial ledger holds only Monday's confirmed entry");

    await withCaseBrowser({ width: 390, theme: "light", javaScriptEnabled: false }, async (context, page) => {
      const reader = await context.newPage();
      await assertUnchangedWeek(reader, base, "D1 initial");

      await openNewEntry(page, base);
      await fillFreshEntry(page, { date: "2026-12-15", minutes: "0", description: "" });

      const zeroMinutes = await submitEntry(page, base);
      assert.equal(zeroMinutes.status, 400, "zero minutes returns a refusal");
      const zeroForm = refusalForm(zeroMinutes.body);
      const minutes = fieldAssociation(zeroForm.page, zeroForm.scope, "minutes");
      assert.equal(minutes.invalid, true, "the Minutes control is marked invalid");
      assert.equal(minutes.reason, "minutes must be a whole number of at least 1.");
      assertRetainedForm(zeroForm.page, zeroForm.scope, { date: "2026-12-15", minutes: "0", description: "" });
      assert.equal(timeEntries(store).length, 1, "the minutes refusal writes nothing");
      await assertUnchangedWeek(reader, base, "D1 after the minutes refusal");

      const form = manualForm(page);
      assert.equal(await form.locator('[data-field="minutes"]').inputValue(), "0", "Minutes opens at the refused value");
      assert.equal(await form.locator('[data-field="description"]').inputValue(), "", "Description stays blank");
      await form.locator('[data-field="minutes"]').fill("60");

      const blankDescription = await submitEntry(page, base);
      assert.equal(blankDescription.status, 400, "a blank confirmed description returns a refusal");
      const descriptionForm = refusalForm(blankDescription.body);
      const description = fieldAssociation(descriptionForm.page, descriptionForm.scope, "description");
      assert.equal(description.invalid, true, "the Description control is marked invalid");
      assert.equal(description.reason, "time entry.description must be nonblank on a confirmed entry");
      assertRetainedForm(descriptionForm.page, descriptionForm.scope, {
        date: "2026-12-15",
        minutes: "60",
        description: "",
      });
      assert.equal(timeEntries(store).length, 1, "the description refusal writes nothing");
      await assertUnchangedWeek(reader, base, "D1 after the description refusal");

      const correction = manualForm(page);
      assert.equal(await correction.locator('[data-field="minutes"]').inputValue(), "60", "Minutes stays at 60");
      await correction.locator('[data-field="description"]').fill("Planning");

      const saved = await submitEntry(page, base);
      assert.equal(saved.status, 303, "the corrected confirmed entry redirects");
      assert.equal(saved.location, "/time", "the redirect names the Time ledger");
      assert.equal(new URL(page.url()).pathname, "/time", "the browser follows the redirect to /time");
      const entries = timeEntries(store);
      assert.equal(entries.length, 2, "exactly one corrected entry is added");
      const added = entries.find((entry) => entry.date === "2026-12-15");
      assert.ok(added !== undefined, "Tuesday's entry is recorded once");
      assert.equal(added.clientId, "client-1");
      assert.equal(added.engagementId, "engagement-1");
      assert.equal(added.projectId, undefined, "no project was supplied or invented");
      assert.equal(added.minutes, 60);
      assert.equal(added.kind, "prep");
      assert.equal(added.type, "billable");
      assert.equal(added.description, "Planning");
      assert.equal(added.state, "confirmed");

      await assertWeekPanels(
        reader,
        base,
        [2, 1, 0, 0, 0, 0, 0],
        ["2", "1", "0", "0", "0", "0", "0"],
        "3 h",
        "D1 final",
      );
    });
  });

  it("D2: at 1366 px light, an unchanged retry is refused again and Workshop makes 6 h with Friday current", async () => {
    const { store, base } = await startApp(CLOCK);
    await seed(store);

    await withCaseBrowser({ width: 1366, theme: "light", javaScriptEnabled: true }, async (context, page) => {
      const reader = await context.newPage();
      await assertUnchangedWeek(reader, base, "D2 initial");

      await openNewEntry(page, base);
      await fillFreshEntry(page, { date: "2026-12-18", minutes: "240", description: "" });

      const blankDescription = await submitEntry(page, base);
      assert.equal(blankDescription.status, 400, "a blank confirmed description returns a refusal");
      const refused = refusalForm(blankDescription.body);
      const description = fieldAssociation(refused.page, refused.scope, "description");
      assert.equal(description.invalid, true, "the Description control is marked invalid");
      assert.equal(description.reason, "time entry.description must be nonblank on a confirmed entry");
      assertRetainedForm(refused.page, refused.scope, { date: "2026-12-18", minutes: "240", description: "" });
      assert.equal(timeEntries(store).length, 1, "the refusal writes nothing");
      await assertUnchangedWeek(reader, base, "D2 after the first refusal");

      const retried = await submitEntry(page, base);
      assert.equal(retried.status, 400, "retrying the unchanged form is refused again");
      const again = refusalForm(retried.body);
      const againDescription = fieldAssociation(again.page, again.scope, "description");
      assert.equal(againDescription.invalid, true, "the Description control is invalid again");
      assert.equal(againDescription.reason, "time entry.description must be nonblank on a confirmed entry");
      assertRetainedForm(again.page, again.scope, { date: "2026-12-18", minutes: "240", description: "" });
      assert.equal(timeEntries(store).length, 1, "the unchanged retry writes nothing");
      await assertUnchangedWeek(reader, base, "D2 after the unchanged retry");

      await manualForm(page).locator('[data-field="description"]').fill("Workshop");
      const saved = await submitEntry(page, base);
      assert.equal(saved.status, 303, "the supplied description confirms the entry");
      assert.equal(saved.location, "/time", "the redirect names the Time ledger");
      assert.equal(new URL(page.url()).pathname, "/time", "the browser follows the redirect to /time");
      const entries = timeEntries(store);
      assert.equal(entries.length, 2, "exactly one entry is added");
      const added = entries.find((entry) => entry.date === "2026-12-18");
      assert.ok(added !== undefined, "Friday's entry is recorded once");
      assert.equal(added.clientId, "client-1");
      assert.equal(added.engagementId, "engagement-1");
      assert.equal(added.projectId, undefined, "no project was supplied or invented");
      assert.equal(added.minutes, 240);
      assert.equal(added.kind, "prep");
      assert.equal(added.type, "billable");
      assert.equal(added.description, "Workshop");
      assert.equal(added.state, "confirmed");

      await assertWeekPanels(
        reader,
        base,
        [2, 0, 0, 0, 4, 0, 0],
        ["2", "0", "0", "0", "4", "0", "0"],
        "6 h",
        "D2 final",
      );
    });
  });

  it("D3: at 390 px dark, reselecting the date from Tuesday to Wednesday to Thursday confirms a 3.5 h week", async () => {
    const { store, base } = await startApp(CLOCK);
    await seed(store);

    await withCaseBrowser({ width: 390, theme: "dark", javaScriptEnabled: true }, async (context, page) => {
      const reader = await context.newPage();
      await assertUnchangedWeek(reader, base, "D3 initial");

      await openNewEntry(page, base);
      await fillFreshEntry(page, { date: "2026-12-15", minutes: "90", description: "Review" });
      const form = manualForm(page);
      assert.equal(await form.locator('[data-field="date"]').inputValue(), "2026-12-15", "Tuesday is selected first");
      await form.locator('[data-field="date"]').fill("2026-12-16");
      assert.equal(await form.locator('[data-field="date"]').inputValue(), "2026-12-16", "Wednesday replaces Tuesday");
      await form.locator('[data-field="date"]').fill("2026-12-17");
      assert.equal(await form.locator('[data-field="date"]').inputValue(), "2026-12-17", "Thursday replaces Wednesday");

      const saved = await submitEntry(page, base);
      assert.equal(saved.status, 303, "the reselected entry confirms");
      assert.equal(saved.location, "/time", "the redirect names the Time ledger");
      assert.equal(new URL(page.url()).pathname, "/time", "the browser follows the redirect to /time");
      const entries = timeEntries(store);
      assert.equal(entries.length, 2, "exactly one reselected entry is added");
      const added = entries.find((entry) => entry.date === "2026-12-17");
      assert.ok(added !== undefined, "Thursday's entry is recorded once");
      assert.equal(entries.some((entry) => entry.date === "2026-12-15" || entry.date === "2026-12-16"), false,
        "neither abandoned date carries an entry");
      assert.equal(added.clientId, "client-1");
      assert.equal(added.engagementId, "engagement-1");
      assert.equal(added.minutes, 90);
      assert.equal(added.kind, "prep");
      assert.equal(added.type, "billable");
      assert.equal(added.description, "Review");
      assert.equal(added.state, "confirmed");

      await assertWeekPanels(
        reader,
        base,
        [2, 0, 0, 1.5, 0, 0, 0],
        ["2", "0", "0", "1.5", "0", "0", "0"],
        "3.5 h",
        "D3 final",
      );
    });
  });
});
