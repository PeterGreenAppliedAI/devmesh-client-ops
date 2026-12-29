/**
 * The server's own time-zone rules for stopped-timer correction previews: the
 * displayed local end controls are resolved against the server's offset
 * intervals, so a browser in another zone previews exactly what the server
 * saves. Each case runs with an explicit server `TZ`, a fresh browser context
 * with its own `timezoneId`, a real temporary store and the registered routes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import type { Locator } from "playwright-core";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { launchChromium, type BrowserPage } from "./browser-styles.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-correction-zones-"));
  roots.push(dir);
  return dir;
}

/** One mutable clock over one shared instant. */
function sharedClock(start: string): { now: () => Date; set: (instant: string) => void } {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    set: (instant: string) => {
      const at = Date.parse(instant);
      assert.equal(Number.isFinite(at), true, `${instant} names a real instant`);
      current = at;
    },
  };
}

interface Reply {
  readonly status: number;
  readonly location: string;
}

/** One real HTTP submission against the registered server. */
function send(base: string, path: string, form?: Record<string, string>): Promise<Reply> {
  const url = new URL(base);
  const body = form === undefined ? "" : new URLSearchParams(form).toString();
  const method = form === undefined ? "GET" : "POST";
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? "") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

interface App {
  readonly store: Store;
  readonly base: string;
  readonly clock: { now: () => Date; set: (instant: string) => void };
}

/** The correction hierarchy: Northwind Advisory, Spring Planning Review ($100, quarter hour) and Website Refresh. */
async function seedCorrectionSite(seeded: Store): Promise<void> {
  await seeded.createClient({ name: "Northwind Advisory" });
  await seeded.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await seeded.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
}

/** One saved entry read through the store snapshot, if it is there. */
function storedEntry(store: Store, id: string) {
  return (store.snapshot().timeEntries ?? []).find((entry) => entry.id === id);
}

/**
 * One fresh unlocked, unpaused timer draft `time-1`, started at the supplied
 * server instant through the registered route and stopped at the supplied
 * instant, leaving the shared clock at the stop.
 */
async function stoppedApp(startInstant: string, stopInstant: string): Promise<App> {
  const clock = sharedClock(stopInstant);
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  await seedCorrectionSite(store);
  const server = await startServer({
    store,
    port: 0,
    routes: registerRoutes(store, { now: clock.now }),
    now: clock.now,
  });
  servers.push(server);
  const base = server.origin;
  clock.set(startInstant);
  const started = await send(base, "/time/timer/start", { projectId: "project-1", kind: "build", startedAt: "" });
  assert.equal(started.status, 303, "the timer starts through its route");
  const startedAt = store.snapshot().runningTimer!.startedAt;
  assert.equal(startedAt, startInstant, "the timer starts at the supplied instant");
  clock.set(stopInstant);
  const stopped = await send(base, "/time/timer/stop", { startedAt, description: "Original" });
  assert.equal(stopped.status, 303, "the timer stops into a draft");
  const draft = storedEntry(store, "time-1")!;
  assert.equal(draft.source, "timer");
  assert.equal(draft.state, "draft");
  assert.equal(draft.startedAt, startInstant);
  assert.equal(draft.endedAt, stopInstant);
  return { store, base, clock };
}

/** Run one case under an explicit server zone, restoring the previous value. */
async function withServerZone<T>(zone: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

/** Open one fresh browser context in the supplied browser zone at one path. */
async function openBrowser<T>(
  timezoneId: string,
  base: string,
  path: string,
  run: (page: BrowserPage) => Promise<T>,
): Promise<T> {
  const browser = await launchChromium();
  const context = await browser.newContext({ timezoneId, viewport: { width: 1366, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(`${base}${path}`, { waitUntil: "load" });
    return await run(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

/** What one editor root shows the person after the fixed script ran. */
interface Reading {
  readonly minutes: string;
  readonly minutesDisabled: boolean;
  readonly previewMinutes: string;
  readonly previewHours: string;
  readonly previewAmount: string;
  readonly endTime: string;
  readonly endDate: string;
  readonly startTime: string;
  readonly noteHidden: boolean;
  readonly warningHidden: boolean;
  readonly badge: string;
  readonly state: string;
  readonly stateLabel: string;
}

/** Read one editor root through its data hooks and the browser's own state. */
async function readEditor(root: Locator): Promise<Reading> {
  return await root.evaluate((node) => {
    const form = node as HTMLElement;
    const text = (selector: string) => (form.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
    const inputOf = (selector: string) => form.querySelector(selector) as HTMLInputElement | null;
    const minutes = inputOf('[data-field="minutes"]');
    const state = form.querySelector('[data-field="state"]') as HTMLSelectElement | null;
    const badge = form.querySelector("[data-state-badge]");
    return {
      minutes: minutes === null ? "" : minutes.value,
      minutesDisabled: minutes === null ? false : minutes.disabled,
      previewMinutes: text("[data-preview-minutes]"),
      previewHours: text("[data-preview-hours]"),
      previewAmount: text("[data-preview-amount]"),
      endTime: inputOf("[data-end-time]")?.value ?? "",
      endDate: inputOf("[data-end-date]")?.value ?? "",
      startTime: inputOf("[data-start-time]")?.value ?? "",
      noteHidden: (form.querySelector("[data-correction-note]") as HTMLElement | null)?.hidden ?? true,
      warningHidden: (form.querySelector("[data-timer-warning]") as HTMLElement | null)?.hidden ?? true,
      badge: badge === null ? "" : (badge.textContent ?? "").trim(),
      state: state === null ? "" : state.value,
      stateLabel: state === null ? "" : (state.selectedOptions[0]?.textContent ?? "").trim(),
    };
  });
}

/** The timer draft editor form of the `/time/time-1` page. */
function timerForm(page: BrowserPage): Locator {
  return page.locator('form[data-time-editor][data-mode="timer"]').first();
}

/** The review form of a confirmed entry's `/time/time-1` page. */
function reviewForm(page: BrowserPage): Locator {
  return page.locator('form[data-time-editor][data-mode="review"]').first();
}

/** Click one submit button and wait for the resulting page load. */
async function submit(button: Locator, page: BrowserPage): Promise<void> {
  await button.click();
  await page.waitForLoadState("load");
}

it("D3: preserves the ordinary overnight correction across a server zone and a UTC browser", async () => {
  await withServerZone("America/New_York", async () => {
    const { store, base } = await stoppedApp("2026-07-15T03:30:30.000Z", "2026-07-15T05:00:00.000Z");
    await openBrowser("UTC", base, "/time/time-1", async (page) => {
      const form = timerForm(page);
      const initial = await readEditor(form);
      assert.equal(initial.startTime, "23:30", "the saved start reads in the server's local clock");
      assert.equal(initial.endDate, "2026-07-15", "the saved end date is July 15");
      assert.equal(initial.endTime, "01:00", "the saved end time is 01:00 on July 15");
      await form.locator("[data-end-date]").fill("2026-07-15");
      await form.locator("[data-end-time]").fill("00:16");
      const changed = await readEditor(form);
      assert.equal(changed.endDate, "2026-07-15");
      assert.equal(changed.endTime, "00:16");
      assert.equal(changed.minutesDisabled, true, "derived Minutes is disabled while the end differs");
      assert.equal(changed.minutes, "45", "23:30:30 to 00:16 is 45 whole minutes");
      assert.equal(changed.previewMinutes, "45 min");
      assert.equal(changed.previewHours, "0.75 h");
      assert.equal(changed.previewAmount, "$75.00");
      assert.equal(changed.noteHidden, false, "the correction note explains the derived minutes");
      await submit(form.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time", "Save draft returns to /time");

      const saved = storedEntry(store, "time-1")!;
      assert.equal(saved.endedAt, "2026-07-15T04:16:00.000Z", "the saved end is the server's 00:16");
      assert.equal(saved.minutes, 45);
      assert.equal(saved.hours, 0.75);
      assert.equal(saved.amount, 75);

      await page.goto(`${base}/time/time-1`, { waitUntil: "load" });
      const reopened = await readEditor(timerForm(page));
      assert.equal(reopened.badge, "Draft", "the saved draft keeps its Draft badge");
      assert.equal(reopened.minutes, "45", "the reopened draft shows the stored 45 minutes");
      assert.equal(reopened.endDate, "2026-07-15");
      assert.equal(reopened.endTime, "00:16");
      assert.equal(reopened.previewHours, "0.75 h");
      assert.equal(reopened.previewAmount, "$75.00");
    });
  });
});

it("D1: previews and saves a UTC server's spring change inside a New York browser", async () => {
  await withServerZone("UTC", async () => {
    const { store, base } = await stoppedApp("2026-03-08T01:30:00.000Z", "2026-03-08T04:00:00.000Z");
    await openBrowser("America/New_York", base, "/time/time-1", async (page) => {
      const form = timerForm(page);
      const initial = await readEditor(form);
      assert.equal(initial.startTime, "01:30", "the start reads in the server's UTC clock");
      assert.equal(initial.endTime, "04:00");
      await form.locator("[data-end-date]").fill("2026-03-08");
      await form.locator("[data-end-time]").fill("03:30");
      const changed = await readEditor(form);
      assert.equal(changed.endDate, "2026-03-08");
      assert.equal(changed.endTime, "03:30");
      assert.equal(changed.minutesDisabled, true);
      assert.equal(changed.minutes, "120", "01:30 to 03:30 in the server's clock is 120 minutes");
      assert.equal(changed.previewMinutes, "120 min");
      assert.equal(changed.previewHours, "2 h");
      assert.equal(changed.previewAmount, "$200.00");
      await submit(form.locator('button[name="state"][value="confirmed"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time", "Confirm entry returns to /time");

      const saved = storedEntry(store, "time-1")!;
      assert.equal(saved.state, "confirmed");
      assert.equal(saved.endedAt, "2026-03-08T03:30:00.000Z");
      assert.equal(saved.minutes, 120);
      assert.equal(saved.hours, 2);
      assert.equal(saved.amount, 200);

      await page.goto(`${base}/time/time-1`, { waitUntil: "load" });
      const reopened = await readEditor(reviewForm(page));
      assert.equal(reopened.state, "confirmed", "the reopened review form selects the confirmed state");
      assert.equal(reopened.stateLabel, "Confirmed");
      assert.equal(reopened.minutes, "120");
      assert.equal(reopened.previewHours, "2 h");
      assert.equal(reopened.previewAmount, "$200.00");
    });
  });
});

it("D2: previews the fall-back server zone's 02:30 end from a UTC browser and saves it as a draft", async () => {
  await withServerZone("America/New_York", async () => {
    const { store, base } = await stoppedApp("2026-11-01T04:30:00.000Z", "2026-11-01T08:00:00.000Z");
    await openBrowser("UTC", base, "/time/time-1", async (page) => {
      const form = timerForm(page);
      const initial = await readEditor(form);
      assert.equal(initial.startTime, "00:30", "the 04:30Z start reads as 00:30 in New York");
      assert.equal(initial.endDate, "2026-11-01");
      assert.equal(initial.endTime, "03:00", "the 08:00Z stop reads as 03:00 in New York");
      await form.locator("[data-end-time]").fill("02:30");
      const changed = await readEditor(form);
      assert.equal(changed.endDate, "2026-11-01");
      assert.equal(changed.endTime, "02:30");
      assert.equal(changed.minutesDisabled, true);
      assert.equal(changed.minutes, "180", "00:30 EDT to 02:30 EST is 180 minutes");
      assert.equal(changed.previewMinutes, "180 min");
      assert.equal(changed.previewHours, "3 h");
      assert.equal(changed.previewAmount, "$300.00");
      await submit(form.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time", "Save draft returns to /time");

      const saved = storedEntry(store, "time-1")!;
      assert.equal(saved.state, "draft");
      assert.equal(saved.endedAt, "2026-11-01T07:30:00.000Z", "02:30 EST is 07:30Z");
      assert.equal(saved.minutes, 180);
      assert.equal(saved.hours, 3);
      assert.equal(saved.amount, 300);

      await page.goto(`${base}/time/time-1`, { waitUntil: "load" });
      const reopened = await readEditor(timerForm(page));
      assert.equal(reopened.badge, "Draft", "the saved draft shows its Draft badge");
      assert.equal(reopened.minutes, "180");
      assert.equal(reopened.endDate, "2026-11-01");
      assert.equal(reopened.endTime, "02:30");
      assert.equal(reopened.previewHours, "3 h");
      assert.equal(reopened.previewAmount, "$300.00");
    });
  });
});

it("resolves a repeated fall-back minute to the earlier occurrence the server saves", async () => {
  await withServerZone("America/New_York", async () => {
    const { store, base } = await stoppedApp("2026-11-01T04:30:00.000Z", "2026-11-01T08:00:00.000Z");
    await openBrowser("UTC", base, "/time/time-1", async (page) => {
      const form = timerForm(page);
      await form.locator("[data-end-time]").fill("01:30");
      const changed = await readEditor(form);
      assert.equal(changed.endTime, "01:30");
      assert.equal(changed.minutesDisabled, true);
      assert.equal(changed.minutes, "60", "00:30 EDT to the earlier 01:30 EDT is 60 minutes");
      assert.equal(changed.previewMinutes, "60 min");
      assert.equal(changed.previewHours, "1 h");
      assert.equal(changed.previewAmount, "$100.00");
      await submit(form.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time");

      const saved = storedEntry(store, "time-1")!;
      assert.equal(saved.endedAt, "2026-11-01T05:30:00.000Z", "the earlier 01:30 EDT occurrence is saved");
      assert.equal(saved.minutes, 60);
      assert.equal(saved.hours, 1);
      assert.equal(saved.amount, 100);
    });
  });
});

it("refuses an edited minute that resolves before a start in the second repeated hour", async () => {
  await withServerZone("America/New_York", async () => {
    const { store, base } = await stoppedApp("2026-11-01T06:30:00.000Z", "2026-11-01T08:00:00.000Z");
    const before = JSON.stringify(storedEntry(store, "time-1"));
    await openBrowser("UTC", base, "/time/time-1", async (page) => {
      const form = timerForm(page);
      await form.locator("[data-end-time]").fill("01:15");
      const invalid = await readEditor(form);
      assert.equal(invalid.endTime, "01:15");
      assert.equal(invalid.minutesDisabled, true, "an end before the exact start disables Minutes");
      assert.equal(invalid.minutes, "", "an end before the exact start derives no minutes");
      assert.equal(invalid.previewMinutes, "—", "the earlier 05:15Z occurrence precedes the stored start");
      assert.equal(invalid.previewHours, "—");
      assert.equal(invalid.previewAmount, "—");
      await submit(form.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time/time-1", "the refused submission stays on the entry");
      const refused = timerForm(page);
      const retained = await readEditor(refused);
      assert.equal(retained.endTime, "01:15", "the refused editor keeps the submitted end time");
      assert.equal(retained.endDate, "2026-11-01", "the refused editor keeps the submitted end date");
      assert.equal(retained.minutesDisabled, true, "the refused editor keeps Minutes disabled");
      assert.equal(retained.previewMinutes, "—", "the refused editor initializes with the unavailable preview");
      assert.equal(retained.previewHours, "—");
      assert.equal(retained.previewAmount, "—");
    });
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the refused edit leaves the stored draft unchanged");
  });
});

it("rejects a nonexistent spring minute in the compact draft fragment and recovers when corrected", async () => {
  await withServerZone("America/New_York", async () => {
    const { store, base } = await stoppedApp("2026-03-08T06:30:00.000Z", "2026-03-08T08:00:00.000Z");
    const before = JSON.stringify(storedEntry(store, "time-1"));
    await openBrowser("UTC", base, "/time", async (page) => {
      await page.locator('[data-draft-review="time-1"]').click();
      const fragment = page.locator("#time-1");
      assert.equal(new URL(page.url()).hash, "#time-1", "the compact review opens its own fragment");
      const form = fragment.locator("form");
      const initial = await readEditor(form);
      assert.equal(initial.startTime, "01:30", "the start reads 01:30 in New York before the spring change");
      assert.equal(initial.endDate, "2026-03-08");
      assert.equal(initial.endTime, "04:00", "the 08:00Z stop reads as 04:00 EDT");
      await fragment.locator("[data-end-time]").fill("02:30");
      const gap = await readEditor(form);
      assert.equal(gap.endTime, "02:30");
      assert.equal(gap.minutesDisabled, true, "02:30 does not exist on the spring-change date");
      assert.equal(gap.minutes, "", "a nonexistent minute derives no minutes");
      assert.equal(gap.previewHours, "—");
      assert.equal(gap.previewAmount, "—");
      await submit(fragment.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time/time-1", "the nonexistent minute is refused");
      const refusedForm = timerForm(page);
      const refused = await readEditor(refusedForm);
      assert.equal(refused.endDate, "2026-03-08", "the refused editor retains the submitted end date");
      assert.equal(refused.endTime, "02:30", "the refused editor retains the submitted end time");
      assert.equal(refused.minutesDisabled, true);
      assert.equal(refused.previewMinutes, "—", "the refused editor initializes with the unavailable preview");
      assert.equal(refused.previewHours, "—");
      assert.equal(refused.previewAmount, "—");
      assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the refused submission preserves the stored draft");

      await refusedForm.locator("[data-end-time]").fill("03:30");
      const recovered = await readEditor(refusedForm);
      assert.equal(recovered.endTime, "03:30");
      assert.equal(recovered.minutesDisabled, true);
      assert.equal(recovered.minutes, "60", "01:30 EST to 03:30 EDT is 60 minutes");
      assert.equal(recovered.previewMinutes, "60 min");
      assert.equal(recovered.previewHours, "1 h");
      assert.equal(recovered.previewAmount, "$100.00");
      await submit(refusedForm.locator('button[name="state"][value="draft"]'), page);
      assert.equal(new URL(page.url()).pathname, "/time", "the corrected draft saves and returns to /time");

      const saved = storedEntry(store, "time-1")!;
      assert.equal(saved.endedAt, "2026-03-08T07:30:00.000Z", "03:30 EDT is 07:30Z");
      assert.equal(saved.minutes, 60);
      assert.equal(saved.hours, 1);
      assert.equal(saved.amount, 100);
      assert.equal(saved.state, "draft");
    });
  });
});
