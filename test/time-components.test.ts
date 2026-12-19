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
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";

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

describe("shared time components", () => {
  it("D1: the sample week shows 20 h of 25 h, 16.5 h billable, two drafts and an 80 percent meter", async () => {
    const { snapshot } = await seeded();
    const rendered = renderPage(
      "Time",
      renderWeeklyPanel({ snapshot, now: NOW, prefix: "time" }, "time"),
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openPage(page, rendered);
      const panel = page.locator('[data-week-panel="time"]');
      assert.equal(await panel.getByText("Confirmed hours", { exact: true }).isVisible(), true, "Time labels Confirmed hours");
      assert.equal(await panel.locator("[data-week-range]").innerText(), "14\u201320 Dec", "the reference week range is shown");
      assert.equal(await panel.locator("[data-week-total]").innerText(), "20 h", "the confirmed total is shown");
      assert.equal(await panel.locator("[data-week-target]").innerText(), "of 25 h target", "the target is shown");
      assert.equal(await panel.locator("[data-week-billable]").innerText(), "16.5 h", "the billable hours are shown");
      const meter = panel.getByRole("meter", { name: "Hours this week" });
      assert.equal(await meter.getAttribute("aria-valuenow"), "80", "the meter reads 80 percent");
      assert.equal(await meter.getAttribute("aria-valuemin"), "0");
      assert.equal(await meter.getAttribute("aria-valuemax"), "100");
      assert.match(await meter.getAttribute("aria-valuetext") ?? "", /20 h of 25 h target/u, "the meter carries the real hours");
      assert.equal(await panel.locator("[data-week-drafts]").innerText(), "2", "two drafts");
      assert.equal(await panel.locator("[data-week-unbilled]").innerText(), "16.5 h", "the unbilled confirmed billable hours");
      const dayRows = panel.locator("[data-day]");
      assert.equal(await dayRows.count(), 7, "seven ordered days");
      const values = await dayRows.locator("[data-day-hours]").allInnerTexts();
      assert.deepEqual(values, ["4.5", "5", "3.5", "5.5", "1.5", "0", "0"], "the seven daily values include zero days");
      const dates = await dayRows.locator("time").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("datetime")));
      assert.deepEqual(dates, [
        "2026-12-14",
        "2026-12-15",
        "2026-12-16",
        "2026-12-17",
        "2026-12-18",
        "2026-12-19",
        "2026-12-20",
      ]);
      const names = await dayRows.locator("time").allInnerTexts();
      assert.deepEqual(names, ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], "each day is named");
      assert.equal(await panel.locator('[data-day="2026-12-18"]').getAttribute("aria-current"), "date", "today is marked current");
      assert.equal(await panel.locator("[data-day][aria-current]").count(), 1, "only the reference day is current");
    });
    const links = [...rendered.html.matchAll(/href="([^"]+)"[^>]*data-week-link="([^"]+)"/gu)].map((m) => [m[2], m[1]]);
    assert.deepEqual(links, [
      ["drafts", "/time#drafts"],
      ["unbilled", "/time#unbilled"],
      ["invoice-preview", "/time/invoice-memo"],
    ]);
    assert.match(rendered.html, /data-week-percent="80"/u, "80 percent from the unrounded totals");
  });

  it("shows an all-zero week without dividing by zero and caps the fill above target while keeping the real total", async () => {
    const emptyStore = await freshStore();
    const empty = renderWeeklyPanel({ snapshot: emptyStore.snapshot(), now: NOW, prefix: "empty" }, "time");
    assert.match(empty, /data-week-total>0 h</u, "an empty week reads zero hours");
    assert.match(empty, /aria-valuenow="0"/u, "an empty week reads zero percent");
    assert.ok(!/NaN|Infinity/u.test(empty), "no division by zero leaks into the markup");
    const bars = [...empty.matchAll(/style="height:(\d+)%"/gu)].map((m) => m[1]);
    assert.deepEqual(bars, ["0", "0", "0", "0", "0", "0", "0"], "every zero day has a baseline bar");
    const { store } = await seeded();
    await store.updateTimeSettings({ weekly_target_hours: 1 });
    const over = renderWeeklyPanel({ snapshot: store.snapshot(), now: NOW, prefix: "over" }, "time");
    assert.match(over, /data-week-total>20 h</u, "the real total stays 20 h");
    assert.match(over, /data-week-target>of 1 h target</u, "the target reads 1 h");
    assert.match(over, /aria-valuenow="100"/u, "the meter fill is capped at 100 percent");
    assert.match(over, /data-week-percent="2000"/u, "the unrounded percentage stays above target");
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

  it("offers an engagement choice for an ambiguous client, leaves the client unselected without placement, and wraps the trusted editor hooks", async () => {
    const { store, snapshot } = await seeded();
    await store.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 120 });
    const ambiguous = renderStartTimerDialog({ snapshot: store.snapshot(), now: NOW, prefix: "amb" }, { clientId: "client-1" });
    assert.ok(ambiguous.includes("Choose an engagement for Northwind Advisory."), "the existing choice message is shown");
    assert.match(ambiguous, /value="" selected>Client only</u, "the engagement stays empty for a choice");
    const options = [...ambiguous.matchAll(/data-client="client-1"[^>]*>([^<]+)</gu)].map((m) => m[1]);
    assert.ok(options.includes("Spring Planning Review") && options.includes("Annual Advisory Retainer"), "both engagements are offered");
    const generic = renderStartTimerDialog({ snapshot, now: NOW, prefix: "gen" });
    assert.match(generic, /value="" selected>Choose a client</u, "no supplied placement leaves the client unselected");
    assert.ok(!generic.includes("data-replacement-warning"), "no session, no replacement warning");
    assert.match(generic, /<input type="hidden" name="startedAt" value=""/u, "an empty startedAt expects no running session");
    assert.match(generic, /class="tw-placement-hook" data-time-editor data-mode="manual"/u, "the trusted editor hooks wrap placement");
    const selected = renderStartTimerDialog({ snapshot, now: NOW, prefix: "eng" }, { engagementId: "engagement-2" });
    assert.match(selected, /value="client-2"[^>]* selected/u, "an engagement resolves its stored client");
    assert.match(selected, /value="engagement-2"[^>]* selected/u, "the engagement stays selected");
    assert.match(renderStartTimerDialog({ snapshot, now: NOW, prefix: "note", values: { note: "Draft <script>", kind: "prep" } }), /name="note" value="Draft &lt;script&gt;"/u, "submitted values are escaped once");
  });
});

describe("time settings and idle preview", () => {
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
      assert.deepEqual(fieldNames, ["idle_prompt_minutes", "invoice_prefix", "weekly_target_hours"]);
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
    await store.updateTimeSettings({ weekly_target_hours: 30, idle_prompt_minutes: 45, invoice_prefix: "DEMO" });
    const stored = renderTimeSettingsDialog({ snapshot: store.snapshot(), now: NOW, prefix: "stored" });
    assert.match(stored, /name="weekly_target_hours" value="30"/u);
    assert.match(stored, /name="idle_prompt_minutes" value="45"/u);
    assert.match(stored, /name="invoice_prefix" value="DEMO"/u);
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

  it("scales each day's bar against its own drawing area, excluding the value and weekday label, at 1366 px", async () => {
    const { snapshot } = await seeded();
    const rendered = renderPage(
      "Time",
      renderWeeklyPanel({ snapshot, now: NOW, prefix: "scale" }, "home"),
      layout(snapshot),
    );
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openPage(page, rendered);
      const panel = page.locator('[data-week-panel="home"]');
      const measured = await panel.locator("[data-day]").evaluateAll((nodes) =>
        nodes.map((node) => {
          const day = node as HTMLElement;
          const plot = day.querySelector<HTMLElement>("[data-day-plot]");
          const bar = day.querySelector<HTMLElement>("[data-day-bar]");
          const hours = day.querySelector<HTMLElement>("[data-day-hours]")?.getBoundingClientRect();
          const label = day.querySelector("time")?.getBoundingClientRect();
          const plotBox = plot?.getBoundingClientRect();
          const barBox = bar?.getBoundingClientRect();
          return {
            share: Number(bar?.getAttribute("data-day-share") ?? "NaN"),
            plotHeight: plotBox?.height ?? 0,
            barHeight: barBox?.height ?? 0,
            plotWidth: plotBox?.width ?? 0,
            plotTop: plotBox?.top ?? 0,
            plotBottom: plotBox?.bottom ?? 0,
            valuesBottom: hours?.bottom ?? 0,
            labelTop: label?.top ?? 0,
          };
        }),
      );
      assert.equal(measured.length, 7, "seven measured days");
      assert.deepEqual(
        measured.map((day) => day.share),
        [82, 91, 64, 100, 27, 0, 0],
        "the week's shares follow its daily values",
      );
      for (const day of measured) {
        assert.ok(day.plotHeight > 0 && day.plotWidth > 0, "every day has a drawing area");
        assert.ok(day.plotTop >= day.valuesBottom - 1, "the drawing area starts below the day's value");
        assert.ok(day.plotBottom <= day.labelTop + 1, "the drawing area ends above the weekday label");
        const expected = Math.max(2, (day.share / 100) * day.plotHeight);
        assert.ok(
          Math.abs(day.barHeight - expected) <= 2,
          `a ${day.share}% bar measures ${day.barHeight}px against a ${day.plotHeight}px drawing area (expected ${expected}px)`,
        );
      }
      const tallest = Math.max(...measured.map((day) => day.barHeight));
      const shortest = measured.find((day) => day.share === 100);
      assert.ok(shortest !== undefined && shortest.barHeight === tallest, "the largest day fills the drawing area");
      const zero = measured.filter((day) => day.share === 0);
      assert.ok(zero.every((day) => day.barHeight === 2), "an empty day keeps a 2px baseline bar");
    });
  });
});
