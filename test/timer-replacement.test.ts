/**
 * D1..D3: the shared Start timer dialog describes the draft the store actually
 * saves and treats a submitted placement group and summary as the destination
 * the displayed form submits.
 *
 * D1 compares the visible bar and warning at 30 seconds with the draft and
 * replacement the guarded action commits. D2 renders the reusable dialog with
 * an original page placement and submitted placement, kind, note and summary,
 * reads the displayed alert and controls, then posts that form through the
 * registered server. D3 drives the Rollout project form through the refusal,
 * reads the correction page and the same dialog rerendered with the refused
 * values, and resubmits the correction's own values with Support chosen. The
 * browser case establishes that corrected selections survive the shared
 * editor script's initialization; raw markup is read only for escaping.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { renderPage } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor } from "../src/layout.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { renderStartTimerDialog, startTimerTrigger, type PlacementChoice } from "../src/time-components.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { launchChromium, withDetachedPage, type BrowserPage } from "./browser-styles.ts";
import { readForm, type FormPage } from "./form-page.ts";
import { Page, attrOf, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "timer-replacement-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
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
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

interface Clock {
  readonly now: () => Date;
  /** Set the shared instant, with second precision, over Friday 18 December 2026 UTC. */
  readonly at: (hour: number, minute: number, second?: number) => void;
}

function controlledClock(): Clock {
  let instant = Date.UTC(2026, 11, 18, 9, 0, 0);
  return {
    now: () => new Date(instant),
    at: (hour: number, minute: number, second = 0) => {
      instant = Date.UTC(2026, 11, 18, hour, minute, second);
    },
  };
}

interface App {
  readonly store: Store;
  readonly base: string;
}

/** One store, the registered routes and the loopback server over one shared clock. */
async function startApp(clock: Clock): Promise<App> {
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  const routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

/**
 * North (client-1) owns Build (engagement-1) with Rollout (project-1); South
 * (client-2) owns Support (engagement-2) with Pilot (project-2) and Sales
 * (engagement-3), in that engagement order.
 */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
  await store.createProject({ engagementId: "engagement-1", name: "Rollout", status: "active" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-2", name: "Support", status: "active" });
  await store.createProject({ engagementId: "engagement-2", name: "Pilot", status: "active" });
  await store.createEngagement({ clientId: "client-2", name: "Sales", status: "active" });
}

/** One research session on Rollout from 09:00 with no saved entries. */
async function startResearch(store: Store): Promise<void> {
  await store.startTimer({ projectId: "project-1", kind: "research" });
}

/** The page's own timer-bar elapsed reading. */
function barElapsed(html: string): string {
  const page = new Page(html);
  const bar = page.withAttr("data-timer")[0];
  assert.ok(bar !== undefined, "the page serves the running timer bar");
  const clock = page.within(bar, "data-timer-clock")[0];
  assert.ok(clock !== undefined, "the timer bar carries its clock element");
  return (clock.text.match(/\d{2}:\d{2}:\d{2}/u) ?? [""])[0];
}

/** One Start timer dialog section of a page: its markup parsed and the form it serves. */
interface Dialog {
  readonly section: PageElement;
  readonly form: FormPage;
  readonly page: Page;
}

function dialogOf(html: string, prefix?: string): Dialog {
  const page = new Page(html);
  const sections = page
    .withAttr("data-start-timer-dialog")
    .filter((element) => prefix === undefined || attrOf(element, "data-start-timer-dialog") === prefix);
  assert.equal(sections.length, 1, `the page serves one Start timer dialog${prefix === undefined ? "" : ` (${prefix})`}`);
  const section = sections[0]!;
  const form = readForm(section.outer);
  assert.equal(form.action, "/time/timer/start", "the dialog posts to the guarded timer-start target");
  assert.equal(form.method, "post", "the dialog submits by post");
  return { section, form, page };
}

/** The correction page's own timer-start form. */
function correctionForm(html: string): FormPage {
  const page = new Page(html);
  const form = page
    .withAttr("data-time-error-form")
    .find((element) => attrOf(element, "data-time-error-form") === "timer-start");
  assert.ok(form !== undefined, "the refusal serves the dedicated corrected Start timer form");
  const read = readForm(form.outer);
  assert.equal(read.action, "/time/timer/start", "the correction posts back to the guarded timer-start target");
  return read;
}

/** One attribute of an element by name, or "" when it carries none. */
function callAttr(element: PageElement, name: string): string {
  return element.attrs.find((entry) => entry.name === name)?.value ?? "";
}

/** How many separate times one phrase is read in a piece of page text. */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The recovery sentence the overlong callout states. */
const RECOVERY_SENTENCE =
  "The current timer exceeds the limit of 24 hours. Stop it with an earlier end time before starting a new timer.";

/**
 * The replacement warning the dialog shows, read from the element the dialog
 * marks for it, or "" when the dialog shows none.
 */
function warningOf(html: string): string {
  const page = new Page(html);
  const dialog = page.withAttr("data-start-timer-dialog")[0];
  assert.ok(dialog !== undefined, "the page serves its scoped Start timer dialog");
  const text = page.within(dialog, "data-replacement-text")[0];
  return text === undefined ? "" : text.text;
}

/** Dismiss the idle prompt the frozen bar opens on load, if it is showing. */
async function dismissIdlePrompt(page: BrowserPage): Promise<void> {
  const keepGoing = page.locator("[data-timer-keep-going]");
  if (await keepGoing.isVisible()) await keepGoing.click();
}

/** The visible text of a select's checked option, trimmed. */
async function checkedLabel(select: import("playwright-core").Locator): Promise<string> {
  return await select.locator("option:checked").evaluate((node) => (node.textContent ?? "").trim());
}

describe("live replacement warning", () => {
  it("D1: the open dialog and the bar cross a minute together without reloading", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 1, 59);
    const at = new Date("2026-12-18T09:01:59.000Z");

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.clock.install({ time: at });
      await page.clock.pauseAt(at);
      const read = async () => ({
        bar: (await page.locator("[data-timer-clock]").first().innerText()).trim(),
        warning: await page.locator("[data-start-timer-dialog] [data-replacement-text]").first().innerText(),
      });

      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      assert.deepEqual(await read(), {
        bar: "00:01:59",
        warning: "Starting a new timer saves the current 1 minute of research as a draft.",
      }, "the Time dialog warns of the one-minute draft at 09:01:59");

      clock.at(9, 2, 1);
      await page.clock.runFor(2000);
      assert.deepEqual(await read(), {
        bar: "00:02:01",
        warning: "Starting a new timer saves the current 2 minutes of research as a draft.",
      }, "the still-open Time dialog follows the bar across the minute");

      for (const path of ["/clients/client-2", "/engagements/engagement-2", "/projects/project-2"]) {
        await page.goto(new URL(path, base).href, { waitUntil: "load" });
        await page.locator("[data-start-timer-trigger]").first().click();
        assert.deepEqual(await read(), {
          bar: "00:02:01",
          warning: "Starting a new timer saves the current 2 minutes of research as a draft.",
        }, `${path} shows the two-minute warning at 09:02:01`);
      }

      const response = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await page.locator("[data-start-timer-dialog] button[type='submit']").first().click();
      const submitted = await response;
      assert.equal(submitted.status(), 303, "Pilot submits the replacement at 09:02:01");
      assert.equal(submitted.headers()["location"], "/time");
      const snapshot = store.snapshot();
      const drafts = (snapshot.timeEntries ?? []).filter((entry) => entry.source === "timer");
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]!.minutes, 2, "the saved draft carries the two live minutes");
      assert.equal(drafts[0]!.projectId, "project-1");
      assert.equal(snapshot.runningTimer?.projectId, "project-2");
      assert.equal(snapshot.runningTimer?.startedAt, "2026-12-18T09:02:01.000Z");
    });
  });

  it("D2: the browser correction keeps the live warning beside the refused values and resubmits", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 1, 59);
    const at = new Date("2026-12-18T09:01:59.000Z");

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.clock.install({ time: at });
      await page.clock.pauseAt(at);
      await page.goto(new URL("/projects/project-1", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      await dialog.locator('select[name="clientId"]').selectOption("client-2");
      assert.equal(await dialog.locator('select[name="engagementId"]').inputValue(), "");
      assert.equal(await dialog.locator('select[name="projectId"]').inputValue(), "");
      await dialog.locator('select[name="kind"]').selectOption("prep");
      await dialog.locator('input[name="note"]').fill("Planning");
      const refusal = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await dialog.locator("button[type='submit']").click();
      const refused = await refusal;
      assert.equal(refused.status(), 400, "the ambiguous placement is refused at 09:01:59");
      const correction = page.locator('[data-time-error-form="timer-start"]');
      assert.equal(await correction.locator('[role="alert"]').innerText().then((t) => t.replace(/\s+/g, " ").trim()),
        "Choose an engagement for South. The choices are Support and Sales.");
      assert.equal(await correction.locator('select[name="clientId"]').inputValue(), "client-2");
      assert.equal(await correction.locator('select[name="engagementId"]').inputValue(), "");
      assert.equal(await correction.locator('select[name="projectId"]').inputValue(), "");
      assert.equal(await correction.locator('select[name="kind"]').inputValue(), "prep");
      assert.equal(await correction.locator('input[name="note"]').inputValue(), "Planning");
      assert.equal(
        await correction.locator("[data-replacement-text]").innerText(),
        "Starting a new timer saves the current 1 minute of research as a draft.",
      );
      assert.equal(store.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0);

      clock.at(9, 2, 1);
      await page.clock.runFor(2000);
      assert.equal(
        await correction.locator("[data-replacement-text]").innerText(),
        "Starting a new timer saves the current 2 minutes of research as a draft.",
        "the correction warning follows the clock",
      );

      const retried = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await correction.locator('select[name="engagementId"]').selectOption("engagement-2");
      await correction.locator("button[type='submit']").click();
      const accepted = await retried;
      assert.equal(accepted.status(), 303);
      assert.equal(accepted.headers()["location"], "/time");
      const snapshot = store.snapshot();
      const drafts = (snapshot.timeEntries ?? []).filter((entry) => entry.source === "timer");
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]!.minutes, 2);
      assert.equal(snapshot.runningTimer?.clientId, "client-2");
      assert.equal(snapshot.runningTimer?.engagementId, "engagement-2");
      assert.equal(snapshot.runningTimer?.projectId, undefined);
      assert.equal(snapshot.runningTimer?.kind, "prep");
      assert.equal(snapshot.runningTimer?.note, "Planning");
      assert.equal(snapshot.runningTimer?.startedAt, "2026-12-18T09:02:01.000Z");
    });
  });

  it("D1: the open dialog turns several hours of draft promise into recovery guidance past the 24-hour limit", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(33, 1);
    const at = clock.now();

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.clock.install({ time: at });
      await page.clock.pauseAt(at);
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await dismissIdlePrompt(page);
      await page.locator("[data-start-timer-trigger]").first().click();

      const callout = page.locator("[data-replacement-warning]");
      const texts = page.locator("[data-start-timer-dialog] [data-replacement-text]");
      const read = async () => ({
        bar: (await page.locator("[data-timer-clock]").first().innerText()).trim(),
        callouts: await callout.count(),
        calloutVisible: await callout.first().isVisible(),
        texts: await texts.count(),
        warning: (await texts.first().innerText()).replace(/\s+/g, " ").trim(),
      });

      assert.deepEqual(await read(), {
        bar: "24:01:00",
        callouts: 1,
        calloutVisible: true,
        texts: 1,
        warning: RECOVERY_SENTENCE,
      }, "the open dialog explains recovery at 24:01:00");

      clock.at(33, 1, 1);
      await page.clock.runFor(1000);
      assert.deepEqual(await read(), {
        bar: "24:01:01",
        callouts: 1,
        calloutVisible: true,
        texts: 1,
        warning: RECOVERY_SENTENCE,
      }, "the recovery message survives the next tick");
    });
  });

  it("D2: the live boundary turns the open draft guidance into recovery and keeps the chosen kind and project", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(33, 0, 59);
    const at = clock.now();
    const original = store.snapshot().runningTimer;
    assert.ok(original !== null && original !== undefined, "the Rollout research session is running");

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.clock.install({ time: at });
      await page.clock.pauseAt(at);
      await page.goto(new URL("/projects/project-2", base).href, { waitUntil: "load" });
      await dismissIdlePrompt(page);
      await page.locator("[data-start-timer-trigger]").first().click();

      const dialog = page.locator("[data-start-timer-dialog]").first();
      assert.equal(await dialog.isVisible(), true, "the Pilot project dialog opens");
      const project = dialog.locator('select[name="projectId"]');
      assert.equal(await project.inputValue(), "project-2", "the dialog preselects the Pilot project");
      assert.equal(await checkedLabel(project), "Pilot", "the project selector shows Pilot");
      const kind = dialog.getByLabel("Kind", { exact: true });
      assert.equal(await kind.inputValue(), "research", "the dialog opens on Research");

      const warning = dialog.locator("[data-replacement-text]");
      assert.equal(await warning.count(), 1, "the dialog shows its sole replacement message");
      const draftSentence = "Starting a new timer saves the current 1440 minutes of research as a draft.";
      assert.equal((await warning.first().innerText()).replace(/\s+/g, " ").trim(), draftSentence,
        "the boundary shows the 1440-minute research draft promise");

      await kind.selectOption("prep");
      assert.equal((await warning.first().innerText()).replace(/\s+/g, " ").trim(), draftSentence,
        "choosing Prep keeps the 1440-minute research draft promise");
      await kind.selectOption("meeting");
      assert.equal((await warning.first().innerText()).replace(/\s+/g, " ").trim(), draftSentence,
        "choosing Meeting keeps the 1440-minute research draft promise");

      clock.at(33, 1);
      await page.clock.runFor(1000);
      assert.equal((await page.locator("[data-timer-clock]").first().innerText()).trim(), "24:01:00",
        "the bar crosses to 24:01:00");
      const callouts = dialog.locator("[data-replacement-warning]");
      assert.equal(await callouts.count(), 1, "the dialog keeps exactly one replacement callout");
      assert.equal(await callouts.first().isVisible(), true, "the replacement callout stays visible");
      const texts = dialog.locator("[data-replacement-text]");
      assert.equal(await texts.count(), 1, "the callout carries one text span");
      assert.equal((await texts.first().innerText()).replace(/\s+/g, " ").trim(), RECOVERY_SENTENCE,
        "the open dialog turns into recovery guidance at 24:01:00");
      assert.equal(await kind.inputValue(), "meeting", "Meeting remains selected");
      assert.equal(await checkedLabel(kind), "Meeting", "the kind selector still shows Meeting");
      assert.equal(await project.inputValue(), "project-2", "Pilot remains selected");
      assert.equal(await checkedLabel(project), "Pilot", "the project selector still shows Pilot");
      assert.deepEqual(store.snapshot().runningTimer, original, "the open dialog submitted and changed nothing");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the open dialog saved nothing");
    });
  });

  it("D3: a paused session at the 24-hour ceiling is corrected through the refusal to Support and resubmitted", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(33, 0);
    await store.pauseTimer();
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger starts empty");
    const paused = store.snapshot().runningTimer;
    assert.ok(paused !== null && paused !== undefined, "the Rollout research session is paused");
    assert.equal(paused!.projectId, "project-1");
    assert.equal(paused!.kind, "research");
    const at = clock.now();

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.clock.install({ time: at });
      await page.clock.pauseAt(at);
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await dismissIdlePrompt(page);
      await page.locator("[data-start-timer-trigger]").first().click();

      const dialog = page.locator("[data-start-timer-dialog]").first();
      assert.equal(await dialog.isVisible(), true, "the Time dialog opens");
      const form = dialog.locator('form[action="/time/timer/start"]');
      const client = form.locator('select[name="clientId"]');
      await client.selectOption("client-2");
      assert.equal(await checkedLabel(client), "South", "the client selector shows South");
      assert.equal(await form.locator('select[name="engagementId"]').inputValue(), "", "Engagement stays blank");
      assert.equal(await form.locator('select[name="projectId"]').inputValue(), "", "Project stays blank");
      await form.getByLabel("Kind", { exact: true }).selectOption("prep");
      await form.getByLabel("Note (optional)", { exact: true }).fill("Planning");

      const refusedResponse = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await form.locator('button[type="submit"]').click();
      const refused = await refusedResponse;
      assert.equal(refused.status(), 400, "the blank engagement is refused at the 1440-minute boundary");

      const correction = page.locator('[data-time-error-form="timer-start"]');
      assert.equal(await correction.count(), 1, "the refusal serves the corrected Start timer form");
      assert.equal(
        (await correction.locator('[role="alert"]').innerText()).replace(/\s+/g, " ").trim(),
        "Choose an engagement for South. The choices are Support and Sales.",
        "the refusal names South's engagement choices",
      );
      const correctionClient = correction.locator('select[name="clientId"]');
      assert.equal(await correctionClient.inputValue(), "client-2", "South stays selected");
      assert.equal(await checkedLabel(correctionClient), "South", "the correction shows South");
      assert.equal(await correction.locator('select[name="engagementId"]').inputValue(), "", "Engagement stays blank");
      assert.equal(await correction.locator('select[name="projectId"]').inputValue(), "", "Project stays blank");
      const correctionKind = correction.locator('select[name="kind"]');
      assert.equal(await correctionKind.inputValue(), "prep", "Prep stays selected");
      assert.equal(await checkedLabel(correctionKind), "Prep", "the correction shows Prep");
      assert.equal(await correction.locator('input[name="note"]').inputValue(), "Planning", "Planning stays under Note (optional)");
      assert.equal(await correction.locator('input[name="startedAt"]').inputValue(), paused!.startedAt,
        "the correction keeps the paused session identity");

      const correctionWarning = correction.locator("[data-replacement-text]");
      assert.equal(await correctionWarning.count(), 1, "the correction shows its sole replacement message");
      assert.equal(
        (await correctionWarning.first().innerText()).replace(/\s+/g, " ").trim(),
        "Starting a new timer saves the current 1440 minutes of research as a draft.",
        "the correction still promises the 1440-minute research draft",
      );
      assert.deepEqual(store.snapshot().runningTimer, paused, "the refusal keeps the paused session unchanged");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal saves nothing to the ledger");

      clock.at(33, 1);
      await page.clock.runFor(60000);
      assert.equal((await page.locator("[data-timer-clock]").first().innerText()).trim(), "24:00:00",
        "the paused bar stays frozen at 24:00:00");
      assert.equal(
        (await correction.locator("[data-replacement-text]").first().innerText()).replace(/\s+/g, " ").trim(),
        "Starting a new timer saves the current 1440 minutes of research as a draft.",
        "the paused warning stays on the 1440-minute draft promise",
      );
      assert.deepEqual(store.snapshot().runningTimer, paused, "the paused session stays unchanged to the second");

      const correctionSubmit = correction.locator('button[type="submit"]');
      const retried = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await correction.locator('select[name="engagementId"]').selectOption("engagement-2");
      await correctionSubmit.click();
      const accepted = await retried;
      assert.equal(accepted.status(), 303, "the corrected submission redirects");
      assert.equal(accepted.headers()["location"], "/time", "the corrected submission returns to Time");
      await page.waitForURL((url) => url.pathname === "/time", { timeout: 15000 });
      assert.equal(new URL(page.url()).pathname, "/time", "the browser arrives at the Time page");

      const snapshot = store.snapshot();
      const drafts = (snapshot.timeEntries ?? []).filter((entry) => entry.source === "timer");
      assert.equal(drafts.length, 1, "the paused Rollout session is saved as one draft");
      const draft = drafts[0]!;
      assert.equal(draft.state, "draft");
      assert.equal(draft.projectId, "project-1");
      assert.equal(draft.kind, "research");
      assert.equal(draft.minutes, 1440, "the saved draft carries the 1440 paused minutes");
      const running = snapshot.runningTimer;
      assert.ok(running !== null && running !== undefined, "a replacement timer is running");
      assert.equal(running!.clientId, "client-2");
      assert.equal(running!.engagementId, "engagement-2");
      assert.equal(running!.projectId, undefined, "the replacement carries no project");
      assert.equal(running!.pausedAt, undefined, "the replacement is running, not paused");
      assert.equal(running!.kind, "prep");
      assert.equal(running!.note, "Planning");
    });
  });
});

describe("start timer replacement", () => {
  it("D1: at 30 seconds the bar and warning agree with the one-minute draft the guarded replacement saves", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    assert.equal(store.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z");

    clock.at(9, 0, 30);
    const projectPage = await send(base, { path: "/projects/project-2" });
    assert.equal(projectPage.status, 200, "the Pilot project page answers 200");
    assert.equal(barElapsed(projectPage.body), "00:00:30", "the bar keeps showing elapsed seconds");
    const dialog = dialogOf(projectPage.body, "project-project-2");
    assert.equal(
      warningOf(projectPage.body),
      "Starting a new timer saves the current 1 minute of research as a draft.",
      "the warning names the one-minute draft the store keeps for a 30-second session",
    );
    assert.deepEqual(
      Object.keys(dialog.form.values).sort(),
      ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"],
      "the dialog submits its six allowed fields",
    );
    assert.equal(dialog.form.value("clientId"), "client-2", "the Pilot page preselects South");
    assert.equal(dialog.form.value("engagementId"), "engagement-2", "the Pilot page preselects Support");
    assert.equal(dialog.form.value("projectId"), "project-2", "the Pilot page preselects Pilot");

    const submitted = await send(base, { method: "POST", path: dialog.form.action, form: dialog.form.values });
    assert.equal(submitted.status, 303, "the displayed form's own submission redirects");
    assert.equal(submitted.headers.location, "/time", "the replacement returns to the Time page");

    const snapshot = store.snapshot();
    const drafts = (snapshot.timeEntries ?? []).filter((entry) => entry.source === "timer");
    assert.equal(drafts.length, 1, "the replaced session is saved as one draft");
    const draft = drafts[0]!;
    assert.equal(draft.state, "draft");
    assert.equal(draft.kind, "research", "the draft keeps the replaced session's research kind");
    assert.equal(draft.minutes, 1, "the saved draft carries the one minute the warning named");
    assert.equal(draft.projectId, "project-1", "the draft stays on Rollout");
    assert.equal(draft.startedAt, "2026-12-18T09:00:00.000Z");
    assert.equal(draft.endedAt, "2026-12-18T09:00:30.000Z", "the draft ends at the replacement instant");

    const replacement = snapshot.runningTimer;
    assert.ok(replacement !== null && replacement !== undefined, "a replacement timer is running");
    assert.equal(replacement!.clientId, "client-2");
    assert.equal(replacement!.engagementId, "engagement-2");
    assert.equal(replacement!.projectId, "project-2", "the replacement starts on Pilot");
    assert.equal(replacement!.startedAt, "2026-12-18T09:00:30.000Z", "the replacement starts at the commit instant");
  });

  it("D2: a dialog rerendered with a submitted placement group and summary shows that destination and posts it", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 10);
    const snapshot = store.snapshot();
    const summary = "Review the destination & try again.";

    const dialogHtml = renderStartTimerDialog(
      {
        snapshot,
        now: clock.now(),
        prefix: "direct",
        values: {
          clientId: "client-2",
          engagementId: "engagement-2",
          projectId: "project-2",
          kind: "prep",
          note: "Planning",
        },
        summary,
      },
      { projectId: "project-1" },
    );

    const { form, section } = dialogOf(`<main>${dialogHtml}</main>`, "direct");
    const alerts = form.page.elements.filter((element) => attrOf(element, "role") === "alert");
    assert.equal(alerts.length, 1, "the dialog carries the form's one alert");
    const alert = alerts[0]!;
    assert.equal(alert.text, summary, "the alert is the decoded submitted summary");
    const clientControl = form.visible("clientId");
    assert.ok(clientControl !== undefined, "the dialog offers the shared client selector");
    assert.ok(
      form.page.elements.indexOf(alert) < form.page.elements.indexOf(clientControl.element),
      "the summary sits above the placement controls",
    );
    assert.equal(
      section.outer.includes("Review the destination &amp; try again."),
      true,
      "the summary is escaped once in the markup",
    );
    assert.equal(
      section.outer.includes("Review the destination & try again."),
      false,
      "the summary carries no raw ampersand",
    );

    assert.equal(form.value("clientId"), "client-2", "the submitted client is selected");
    assert.equal(form.value("engagementId"), "engagement-2", "the submitted engagement is selected");
    assert.equal(form.value("projectId"), "project-2", "the submitted project is selected");
    assert.equal(form.value("kind"), "prep", "the submitted kind is selected");
    assert.equal(form.value("note"), "Planning", "the submitted note is restored");
    assert.equal(
      form.value("startedAt"),
      "2026-12-18T09:00:00.000Z",
      "the hidden session identity stays authoritative from the snapshot",
    );

    const submitted = await send(base, { method: "POST", path: form.action, form: form.values });
    assert.equal(submitted.status, 303, "the rendered form's submission redirects");
    assert.equal(submitted.headers.location, "/time", "the replacement returns to the Time page");

    const after = store.snapshot();
    const drafts = (after.timeEntries ?? []).filter((entry) => entry.source === "timer");
    assert.equal(drafts.length, 1, "the replaced Rollout session is saved as one draft");
    const draft = drafts[0]!;
    assert.equal(draft.minutes, 10, "the draft records the ten elapsed minutes");
    assert.equal(draft.kind, "research", "the draft keeps the replaced session's kind");
    assert.equal(draft.projectId, "project-1", "the draft stays on Rollout");
    assert.equal(draft.clientId, "client-1");
    assert.equal(draft.engagementId, "engagement-1");

    const replacement = after.runningTimer;
    assert.ok(replacement !== null && replacement !== undefined, "the replacement timer is running");
    assert.equal(replacement!.clientId, "client-2");
    assert.equal(replacement!.engagementId, "engagement-2");
    assert.equal(replacement!.projectId, "project-2", "the replacement starts on the submitted project");
    assert.equal(replacement!.kind, "prep", "the replacement carries the submitted kind");
    assert.equal(replacement!.note, "Planning", "the replacement carries the submitted note");
    assert.equal(replacement!.startedAt, "2026-12-18T09:10:00.000Z", "the replacement started at the shared instant");
  });

  it("D3: a refused placement is corrected in place and resubmitted without a project", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 10);

    const projectPage = await send(base, { path: "/projects/project-1" });
    assert.equal(projectPage.status, 200, "the Rollout project page answers 200");
    const rolloutForm = dialogOf(projectPage.body, "project-project-1").form;
    assert.equal(rolloutForm.value("projectId"), "project-1", "the Rollout dialog preselects Rollout");

    const refusal = await send(base, {
      method: "POST",
      path: rolloutForm.action,
      form: {
        ...rolloutForm.values,
        clientId: "client-2",
        engagementId: "",
        projectId: "",
        kind: "prep",
        note: "Planning",
      },
    });
    assert.equal(refusal.status, 400, "an ambiguous client is refused in place");
    const refusalMessage =
      "Choose an engagement for South. The choices are Support and Sales.";
    const corrected = correctionForm(refusal.body);
    assert.equal(corrected.alert, refusalMessage, "the correction page states the refusal in the alert");
    assert.deepEqual(
      corrected.alertItems,
      [refusalMessage],
      "the alert lists the one placement refusal once",
    );
    const engagementField = corrected.visible("engagementId");
    assert.ok(engagementField !== undefined, "the correction shows the engagement control");
    assert.equal(engagementField!.invalid, true, "the engagement control is marked invalid");
    assert.equal(engagementField!.messages.join(" "), refusalMessage, "the engagement control describes the refusal");
    assert.deepEqual(
      engagementField!.inlineErrors,
      [refusalMessage],
      "the refusal is repeated once beneath Engagement",
    );
    assert.equal(
      engagementField!.describedBy.length,
      1,
      "the engagement control's description has one unique target",
    );
    const fieldError = corrected.page.byId(engagementField!.describedBy[0]!);
    assert.ok(fieldError !== undefined, "the description token resolves to a rendered element");
    const labelled = corrected.page
      .descendants(corrected.element)
      .find((element) => callAttr(element, "data-field-errors") === "engagementId");
    assert.ok(labelled !== undefined, "the refusal is grouped under the field it corrects");
    assert.equal(corrected.page.descendants(labelled).includes(fieldError!), true, "the inline message sits in its grouping");
    assert.equal(
      occurrences(corrected.page.having("role", "alert")[0]!.text, refusalMessage),
      1,
      "the alert shows the refusal once",
    );

    assert.equal(corrected.value("clientId"), "client-2", "the correction keeps South");
    assert.equal(corrected.value("engagementId"), "", "the correction keeps the empty engagement");
    assert.equal(corrected.value("projectId"), "", "the correction keeps the cleared project");
    assert.equal(corrected.value("kind"), "prep", "the correction keeps the submitted kind");
    assert.equal(corrected.value("note"), "Planning", "the correction keeps the submitted note");
    assert.equal(corrected.value("startedAt"), "2026-12-18T09:00:00.000Z", "the correction keeps the session identity");

    const refused = store.snapshot();
    assert.equal(refused.runningTimer?.startedAt, "2026-12-18T09:00:00.000Z", "the original timer keeps running");
    assert.equal((refused.timeEntries ?? []).length, 0, "the refusal saves no entry");

    // The same dialog, rerendered over Rollout with the refused values and the
    // summary, shows the same destination and alert as the correction page.
    const rerendered = renderStartTimerDialog(
      {
        snapshot: refused,
        now: clock.now(),
        prefix: "rerender",
        values: {
          clientId: corrected.value("clientId"),
          engagementId: corrected.value("engagementId"),
          projectId: corrected.value("projectId"),
          kind: corrected.value("kind"),
          note: corrected.value("note"),
        },
        summary: refusalMessage,
      },
      { projectId: "project-1" },
    );
    const rerenderedDialog = dialogOf(`<main>${rerendered}</main>`, "rerender");
    const rerenderedForm = rerenderedDialog.form;
    assert.equal(rerenderedForm.alert, corrected.alert, "the rerendered dialog states the same alert");
    for (const field of ["clientId", "engagementId", "projectId", "kind", "note", "startedAt"]) {
      assert.equal(
        rerenderedForm.value(field),
        corrected.value(field),
        `the rerendered dialog selects the same ${field} as the correction page`,
      );
    }
    assert.equal(rerenderedForm.value("engagementId"), "", "the rerendered dialog shows the unresolved empty engagement");
    assert.equal(rerenderedForm.value("projectId"), "", "the rerendered dialog shows a cleared project");
    assert.equal(
      rerenderedDialog.page.within(rerenderedDialog.section, "data-placement-prerequisite")[0]?.text ?? "",
      "Choose an engagement for South.",
      "the rerendered dialog prompts for South's engagement above its controls",
    );
    assert.equal(
      rerenderedDialog.section.outer.includes("data-placement-prerequisite hidden"),
      false,
      "the rerendered dialog shows the engagement choice prompt",
    );

    // Choosing Support on the correction page and resubmitting with the project
    // left empty saves the Rollout draft and starts South / Support.
    const retried = await send(base, {
      method: "POST",
      path: corrected.action,
      form: { ...corrected.values, engagementId: "engagement-2" },
    });
    assert.equal(retried.status, 303, "the corrected submission redirects");
    assert.equal(retried.headers.location, "/time", "the corrected submission returns to Time");

    const after = store.snapshot();
    const drafts = (after.timeEntries ?? []).filter((entry) => entry.source === "timer");
    assert.equal(drafts.length, 1, "the replaced Rollout session is saved as one draft");
    const draft = drafts[0]!;
    assert.equal(draft.projectId, "project-1", "the draft stays on Rollout");
    assert.equal(draft.minutes, 10, "the draft records the ten elapsed minutes");
    assert.equal(draft.kind, "research", "the draft keeps the replaced session's kind");

    const replacement = after.runningTimer;
    assert.ok(replacement !== null && replacement !== undefined, "the replacement timer is running");
    assert.equal(replacement!.clientId, "client-2");
    assert.equal(replacement!.engagementId, "engagement-2");
    assert.equal(replacement!.projectId, undefined, "the replacement carries no project");
    assert.equal(replacement!.kind, "prep");
    assert.equal(replacement!.note, "Planning");
    assert.equal(replacement!.startedAt, "2026-12-18T09:10:00.000Z");
  });

  it("D1: a refused Start timer from Time is corrected to South and Support with the Planning note kept", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const ledger = await send(base, { path: "/time" });
    assert.equal(ledger.status, 200, "the Time page answers 200");
    const dialog = dialogOf(ledger.body).form;
    assert.equal(dialog.value("note"), "", "the Start timer dialog offers an empty note");

    const refused = await send(base, {
      method: "POST",
      path: dialog.action,
      form: {
        ...dialog.values,
        clientId: "",
        engagementId: "",
        projectId: "",
        kind: "prep",
        note: "Planning",
        startedAt: "",
      },
    });
    assert.equal(refused.status, 400, "a fully cleared placement is refused");
    const blankPlacement = correctionForm(refused.body);
    assert.equal(blankPlacement.alert, "Choose a client, engagement or project.");
    assert.equal(blankPlacement.value("clientId"), "", "the refusal keeps the blank client");
    assert.equal(blankPlacement.value("engagementId"), "", "the refusal keeps the blank engagement");
    assert.equal(blankPlacement.value("projectId"), "", "the refusal keeps the blank project");
    assert.equal(blankPlacement.value("kind"), "prep", "the refusal keeps the Prep kind");
    assert.equal(blankPlacement.value("note"), "Planning", "the refusal keeps the note");
    assert.equal(blankPlacement.value("startedAt"), "", "the refusal keeps the empty session identity");
    const firstNote = blankPlacement.visible("note");
    assert.ok(firstNote !== undefined, "the correction serves the visible note control");
    assert.equal(firstNote!.label, "Note (optional)", "the note caption names the field optional");
    assert.equal(firstNote!.optional, true, "the associated label marks the note optional");
    assert.equal(firstNote!.required, false, "the note stays non-required");
    assert.equal(firstNote!.value, "Planning", "the refused note reads back under Note (optional)");
    const offeredClients = blankPlacement.visible("clientId")!.choices.map((choice) => ({
      value: choice.value,
      label: choice.label,
    }));
    assert.ok(
      offeredClients.some((choice) => choice.value === "client-2" && choice.label === "South"),
      "the correction offers South as a client choice",
    );
    const offeredEngagements = blankPlacement.visible("engagementId")!.choices.map((choice) => ({
      value: choice.value,
      label: choice.label,
    }));
    assert.ok(
      offeredEngagements.some((choice) => choice.value === "engagement-2" && choice.label === "Support") &&
        offeredEngagements.some((choice) => choice.value === "engagement-3" && choice.label === "Sales"),
      "the correction offers South's engagements with their stored IDs",
    );
    assert.equal(store.snapshot().runningTimer, null, "the refusal leaves the timer slot empty");

    const southOnly = await send(base, {
      method: "POST",
      path: blankPlacement.action,
      form: { ...blankPlacement.values, clientId: "client-2" },
    });
    assert.equal(southOnly.status, 400, "an ambiguous client is refused");
    const ambiguous = correctionForm(southOnly.body);
    assert.equal(
      ambiguous.alert,
      "Choose an engagement for South. The choices are Support and Sales.",
    );
    assert.equal(ambiguous.value("clientId"), "client-2", "the correction keeps South selected");
    assert.equal(ambiguous.value("engagementId"), "", "the correction keeps the empty engagement");
    assert.equal(ambiguous.value("projectId"), "", "the correction keeps the empty project");
    assert.equal(ambiguous.value("kind"), "prep", "the correction keeps Prep selected");
    assert.equal(ambiguous.value("startedAt"), "", "the correction keeps the empty session identity");
    const secondNote = ambiguous.visible("note");
    assert.ok(secondNote !== undefined, "the correction still serves the visible note control");
    assert.equal(secondNote!.label, "Note (optional)", "the note caption still names the field optional");
    assert.equal(secondNote!.optional, true, "the retried correction still marks the note optional");
    assert.equal(secondNote!.required, false, "the retried correction keeps the note non-required");
    assert.equal(secondNote!.value, "Planning", "Planning stays under Note (optional)");
    assert.equal(store.snapshot().runningTimer, null, "the ambiguous client still leaves the timer slot empty");

    const chosen = await send(base, {
      method: "POST",
      path: ambiguous.action,
      form: { ...ambiguous.values, engagementId: "engagement-2" },
    });
    assert.equal(chosen.status, 303, "the corrected submission redirects");
    assert.equal(chosen.headers.location, "/time", "the corrected submission returns to Time");
    const running = store.snapshot().runningTimer;
    assert.ok(running !== null, "the corrected submission starts one timer");
    assert.equal(running!.clientId, "client-2");
    assert.equal(running!.engagementId, "engagement-2");
    assert.equal(running!.projectId, undefined, "the corrected timer carries no project");
    assert.equal(running!.kind, "prep");
    assert.equal(running!.note, "Planning");
  });

  it("D2: an unchanged retry of a refused Start timer keeps South, Research and the empty optional note", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const ledger = await send(base, { path: "/time" });
    assert.equal(ledger.status, 200, "the Time page answers 200");
    const dialog = dialogOf(ledger.body).form;
    assert.equal(dialog.value("kind"), "research", "the dialog defaults to Research");
    assert.equal(dialog.value("note"), "", "the dialog offers an empty note");

    const refused = await send(base, {
      method: "POST",
      path: dialog.action,
      form: { ...dialog.values, clientId: "client-2" },
    });
    assert.equal(refused.status, 400, "an ambiguous client is refused");
    const message =
      "Choose an engagement for South. The choices are Support and Sales.";
    const check = (html: string, where: string): FormPage => {
      const form = correctionForm(html);
      assert.equal(form.alert, message, `${where}: the correction states the refusal in the alert`);
      assert.equal(form.value("clientId"), "client-2", `${where}: South stays selected`);
      assert.equal(
        form.visible("clientId")!.choices.find((choice) => choice.selected)?.label,
        "South",
        `${where}: the client selector shows South`,
      );
      assert.equal(form.value("engagementId"), "", `${where}: the engagement stays blank`);
      assert.equal(form.value("projectId"), "", `${where}: the project stays blank`);
      assert.equal(form.value("kind"), "research", `${where}: Research stays selected`);
      assert.equal(
        form.visible("kind")!.choices.find((choice) => choice.selected)?.label,
        "Research",
        `${where}: the kind selector shows Research`,
      );
      assert.equal(form.value("startedAt"), "", `${where}: the session identity stays empty`);
      const note = form.visible("note");
      assert.ok(note !== undefined, `${where}: the correction serves the visible note control`);
      assert.equal(note!.label, "Note (optional)", `${where}: the note caption names the field optional`);
      assert.equal(note!.optional, true, `${where}: the associated label marks the note optional`);
      assert.equal(note!.required, false, `${where}: the note stays non-required`);
      assert.equal(note!.enabled, true, `${where}: the empty note control stays enabled`);
      assert.equal(note!.value, "", `${where}: the note stays empty`);
      assert.ok("note" in form.values, `${where}: the empty note is part of the submitted values`);
      assert.equal(form.values["note"], "", `${where}: the empty note submits as the empty string`);
      assert.equal(store.snapshot().runningTimer, null, `${where}: the timer slot stays empty`);
      return form;
    };

    const first = check(refused.body, "first refusal");
    const offeredEngagements = first.visible("engagementId")!.choices;
    assert.ok(
      offeredEngagements.some((choice) => choice.value === "engagement-2" && choice.label === "Support") &&
        offeredEngagements.some((choice) => choice.value === "engagement-3" && choice.label === "Sales"),
      "the correction offers Support and Sales with their stored IDs",
    );

    const retried = await send(base, { method: "POST", path: first.action, form: { ...first.values } });
    assert.equal(retried.status, 400, "the unchanged retry is refused again");
    const second = check(retried.body, "unchanged retry");

    const chosen = await send(base, {
      method: "POST",
      path: second.action,
      form: { ...second.values, engagementId: "engagement-3" },
    });
    assert.equal(chosen.status, 303, "the corrected submission redirects");
    assert.equal(chosen.headers.location, "/time", "the corrected submission returns to Time");
    const running = store.snapshot().runningTimer;
    assert.ok(running !== null, "the corrected submission starts one timer");
    assert.equal(running!.clientId, "client-2");
    assert.equal(running!.engagementId, "engagement-3");
    assert.equal(running!.projectId, undefined, "the corrected timer carries no project");
    assert.equal(running!.kind, "research");
    assert.equal(running!.note, "", "the timer records the empty-string note");
  });

  it("D3: a refused Start timer in the browser keeps the Workshop note through engagement changes", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      assert.equal(await dialog.isVisible(), true, "the Start timer dialog opens from the Time page");
      const dialogForm = dialog.locator("form[action='/time/timer/start']");
      await dialogForm.locator('select[name="clientId"]').selectOption("client-2");
      await dialogForm.locator('select[name="kind"]').selectOption("prep");
      await dialogForm.locator('input[name="note"]').fill("Workshop");
      assert.equal(await dialogForm.locator('select[name="clientId"]').inputValue(), "client-2");
      assert.equal(await dialogForm.locator('select[name="engagementId"]').inputValue(), "");
      assert.equal(await dialogForm.locator('select[name="projectId"]').inputValue(), "");
      assert.equal(await dialogForm.locator('input[name="startedAt"]').inputValue(), "");

      const refusalResponse = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await dialogForm.locator('button[type="submit"]').click();
      const refused = await refusalResponse;
      assert.equal(refused.status(), 400, "the blank engagement is refused");
      assert.equal(store.snapshot().runningTimer, null, "the refusal leaves the timer slot empty");

      const correction = page.locator('[data-time-error-form="timer-start"]');
      assert.equal(await correction.count(), 1, "the refusal serves the corrected Start timer form");
      const alert = correction.locator('[role="alert"]');
      assert.equal(
        (await alert.innerText()).replace(/\s+/g, " ").trim(),
        "Choose an engagement for South. The choices are Support and Sales.",
      );
      const engagement = correction.locator('select[name="engagementId"]');
      await engagement.selectOption("engagement-2");
      assert.equal(await engagement.inputValue(), "engagement-2", "the correction takes Support");
      await engagement.selectOption("engagement-3");
      assert.equal(await engagement.inputValue(), "engagement-3", "the correction then changes to Sales");
      const note = correction.getByLabel("Note (optional)", { exact: true });
      assert.equal(await note.inputValue(), "Workshop", "Workshop stays visible under Note (optional)");
      assert.equal(await correction.locator('input[name="startedAt"]').inputValue(), "", "the correction keeps the empty session identity");

      const submittedResponse = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start",
      );
      await correction.locator('button[type="submit"]').click();
      const submitted = await submittedResponse;
      assert.equal(submitted.status(), 303, "the corrected submission redirects");
      assert.equal(submitted.headers()["location"], "/time", "the corrected submission returns to Time");

      const running = store.snapshot().runningTimer;
      assert.ok(running !== null, "the corrected submission starts one timer");
      assert.equal(running!.clientId, "client-2");
      assert.equal(running!.engagementId, "engagement-3");
      assert.equal(running!.projectId, undefined, "the corrected timer carries no project");
      assert.equal(running!.kind, "prep");
      assert.equal(running!.note, "Workshop");
    });
  });

  it("D1: an idle timer's refused South placement clears its field reason in the browser once an engagement is chosen", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const refusalText = "Choose an engagement for South. The choices are Support and Sales.";

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      const dialogForm = dialog.locator("form[action='/time/timer/start']");
      await dialogForm.locator('select[name="clientId"]').selectOption("client-2");
      await dialogForm.locator('select[name="kind"]').selectOption("prep");
      await dialogForm.locator('input[name="note"]').fill("Planning");
      const refused = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        dialogForm.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused[0].status(), 400, "the ambiguous South placement is refused");
      const correction = page.locator('[data-time-error-form="timer-start"]');
      assert.equal(
        (await correction.locator('[role="alert"]').innerText()).replace(/\s+/g, " ").trim(),
        refusalText,
        "the alert states the engagement instruction",
      );
      const engagement = correction.locator('select[name="engagementId"]');
      const described = await engagement.getAttribute("aria-describedby");
      assert.ok(described !== null && described !== "", "the engagement control names its description");
      const inlineReason = correction.locator(`[id="${described}"]`);
      assert.equal(await inlineReason.count(), 1, "the description token resolves to one element");
      assert.equal((await inlineReason.innerText()).replace(/\s+/g, " ").trim(), refusalText);
      assert.equal(await engagement.getAttribute("aria-invalid"), "true", "Engagement is marked invalid after initialization");
      assert.equal(
        await correction.locator(`[data-field-errors="engagementId"] [data-field-error="engagementId"]`).count(),
        1,
        "the reason is grouped once under Engagement",
      );

      await engagement.selectOption("engagement-2");
      await engagement.selectOption("engagement-3");
      assert.equal(await engagement.inputValue(), "engagement-3", "Sales stays selected");
      assert.equal(await engagement.getAttribute("aria-invalid"), null, "choosing an engagement clears the invalid mark");
      assert.equal(await engagement.getAttribute("aria-describedby"), null, "choosing an engagement clears the description");
      assert.equal(
        await correction.locator('[data-field-error="engagementId"]').count(),
        0,
        "choosing an engagement removes the inline reason",
      );
      assert.equal(
        (await correction.locator('[role="alert"]').innerText()).replace(/\s+/g, " ").trim(),
        refusalText,
        "the server-rendered alert stays after the field reason resolves",
      );

      const submitted = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        correction.locator('button[type="submit"]').click(),
      ]);
      assert.equal(submitted[0].status(), 303, "the corrected submission redirects");
      assert.equal(submitted[0].headers()["location"], "/time");
    });

    const running = store.snapshot().runningTimer;
    assert.ok(running !== null && running !== undefined, "the corrected submission starts one timer");
    assert.equal(running!.clientId, "client-2");
    assert.equal(running!.engagementId, "engagement-3", "the timer belongs to Sales");
    assert.equal(running!.projectId, undefined, "the timer carries no project");
    assert.equal(running!.kind, "prep");
    assert.equal(running!.note, "Planning");
    assert.equal(running!.startedAt, "2026-12-18T09:00:00.000Z", "the timer starts at the clock instant");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "no draft is saved by a start");
  });

  it("D1: a client change from a fresh refusal clears the engagement field reason in the browser", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      const dialogForm = dialog.locator("form[action='/time/timer/start']");
      await dialogForm.locator('select[name="clientId"]').selectOption("client-2");
      await dialogForm.locator('select[name="engagementId"]').selectOption("");
      const refused = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        dialogForm.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused[0].status(), 400, "the blank South engagement is refused");
      const correction = page.locator('[data-time-error-form="timer-start"]');
      const engagement = correction.locator('select[name="engagementId"]');
      assert.equal(await engagement.getAttribute("aria-invalid"), "true", "Engagement starts marked invalid");
      assert.equal(
        await correction.locator('[data-field-error="engagementId"]').count(),
        1,
        "the fresh refusal shows its engagement reason once",
      );
      const client = correction.locator('select[name="clientId"]');
      await client.selectOption("client-1");
      assert.equal(await engagement.getAttribute("aria-invalid"), null, "a client change clears the engagement refusal");
      assert.equal(await engagement.getAttribute("aria-describedby"), null, "a client change clears the description");
      assert.equal(
        await correction.locator('[data-field-error="engagementId"]').count(),
        0,
        "a client change removes the stale engagement reason",
      );
    });
  });

  it("D1: a scriptless Start timer correction from Time explains the engagement choices and keeps the refused values", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 1, 59);

    const browser = await launchChromium();
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      const form = dialog.locator('form[action="/time/timer/start"]');
      await form.locator('select[name="clientId"]').selectOption("client-2");
      await form.locator('select[name="kind"]').selectOption("prep");
      await form.locator('input[name="note"]').fill("Planning");
      const refused = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        form.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused[0].status(), 400, "the ambiguous placement is refused at 09:01:59");
      assert.equal(new URL(refused[0].url()).pathname, "/time/timer/start");

      const correction = page.locator('[data-time-error-form="timer-start"]');
      assert.equal(
        (await correction.locator('[role="alert"]').innerText()).replace(/\s+/g, " ").trim(),
        "Choose an engagement for South. The choices are Support and Sales.",
      );
      assert.equal(await correction.locator('select[name="clientId"]').inputValue(), "client-2");
      assert.equal(await correction.locator('select[name="engagementId"]').inputValue(), "");
      assert.equal(await correction.locator('select[name="projectId"]').inputValue(), "");
      assert.equal(await correction.locator('select[name="kind"]').inputValue(), "prep");
      assert.equal(await correction.locator('input[name="note"]').inputValue(), "Planning");
      const offered = await correction.locator('select[name="engagementId"] option').evaluateAll((nodes) =>
        nodes.filter((node) => !(node as HTMLOptionElement).hidden && !(node as HTMLOptionElement).disabled).map((node) => (node.textContent ?? "").trim()),
      );
      assert.deepEqual(offered, ["Choose an engagement", "Support", "Sales"], "only South's engagements are offered");
      assert.equal(store.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z", "the original timer keeps running");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal saves nothing");
    } finally {
      await context.close();
      await browser.close();
    }
  });

  it("D2: a refused Start timer keeps the visible labels and reports an invalid kind beside the preserved placement", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 1, 59);
    const ledger = await send(base, { path: "/time" });
    const dialog = dialogOf(ledger.body).form;
    const ambiguous = await send(base, {
      method: "POST",
      path: dialog.action,
      form: { ...dialog.values, clientId: "client-2", engagementId: "", projectId: "", kind: "prep", note: "Planning" },
    });
    assert.equal(ambiguous.status, 400);
    const first = correctionForm(ambiguous.body);
    assert.equal(first.alert, "Choose an engagement for South. The choices are Support and Sales.");
    const engagement = first.visible("engagementId");
    assert.ok(engagement !== undefined);
    assert.equal(engagement!.label, "Engagement (required)");
    assert.equal(engagement!.required, true);
    assert.equal(engagement!.choices.find((choice) => choice.value === "")?.label, "Choose an engagement");
    clock.at(9, 2, 1);
    const invalidKind = await send(base, {
      method: "POST",
      path: first.action,
      form: { ...first.values, engagementId: "engagement-2", projectId: "project-2", kind: "other" },
    });
    assert.equal(invalidKind.status, 400);
    const second = correctionForm(invalidKind.body);
    assert.equal(second.alert, "Kind must be one of meeting, build, prep, research, admin.");
    assert.equal(second.value("clientId"), "client-2");
    assert.equal(second.value("engagementId"), "engagement-2");
    assert.equal(second.value("projectId"), "project-2");
    assert.equal(second.value("note"), "Planning");
    assert.equal(store.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);
    const corrected = await send(base, {
      method: "POST",
      path: second.action,
      form: { ...second.values, kind: "prep" },
    });
    assert.equal(corrected.status, 303);
    assert.equal(corrected.headers.location, "/time");
    const drafts = (store.snapshot().timeEntries ?? []).filter((entry) => entry.source === "timer");
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.minutes, 2);
    assert.equal(drafts[0]!.projectId, "project-1");
    assert.equal(store.snapshot().runningTimer?.engagementId, "engagement-2");
    assert.equal(store.snapshot().runningTimer?.projectId, "project-2");
  });

  it("D3: the live correction synchronizes the engagement label, clears a stale project and resubmits after choosing Sales", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(9, 1, 59);

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      const keepGoing = page.locator("[data-timer-keep-going]");
      if (await keepGoing.isVisible()) await keepGoing.click();
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialogForm = page.locator("[data-start-timer-dialog] form").first();
      await dialogForm.locator('select[name="clientId"]').selectOption("client-2");
      await dialogForm.locator('select[name="kind"]').selectOption("prep");
      await dialogForm.locator('input[name="note"]').fill("Planning");
      const refused = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        dialogForm.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused[0].status(), 400, "the ambiguous placement is refused");
      const correction = page.locator('[data-time-error-form="timer-start"]');
      const engagement = correction.locator('select[name="engagementId"]');
      const project = correction.locator('select[name="projectId"]');
      assert.equal(await engagement.evaluate((node) => (node as HTMLSelectElement).required), true);
      assert.equal(
        await correction.locator('label[for="' + (await engagement.getAttribute("id")) + '"]').innerText(),
        "Engagement (required)",
      );
      assert.equal(await engagement.locator('option').first().innerText(), "Choose an engagement");

      await engagement.selectOption("engagement-2");
      await project.selectOption("project-2");
      assert.equal(await project.inputValue(), "project-2");
      await correction.locator('select[name="clientId"]').selectOption("client-1");
      assert.equal(await engagement.inputValue(), "engagement-1", "North's sole visible engagement is inferred");
      assert.equal(await engagement.locator('option').first().innerText(), "Client only");
      assert.equal(
        await correction.locator('label[for="' + (await engagement.getAttribute("id")) + '"]').innerText(),
        "Engagement (optional)",
        "a sole engagement restores the optional treatment",
      );
      assert.equal(await engagement.evaluate((node) => (node as HTMLSelectElement).required), false);
      assert.equal(await project.inputValue(), "", "switching to North clears the stale Pilot project");
      await correction.locator('select[name="clientId"]').selectOption("client-2");
      assert.equal(await engagement.inputValue(), "", "returning to South restores the empty prompt");
      assert.equal(await engagement.locator('option').first().innerText(), "Choose an engagement");
      assert.equal(
        await correction.locator('label[for="' + (await engagement.getAttribute("id")) + '"]').innerText(),
        "Engagement (required)",
      );
      assert.equal(await project.inputValue(), "", "returning to South keeps the project empty");
      assert.equal(
        await correction.locator("[data-placement-prerequisite]").innerText(),
        "Choose an engagement for South.",
      );
      await engagement.selectOption("engagement-2");
      await project.selectOption("project-2");
      await engagement.selectOption("engagement-3");
      assert.equal(await project.inputValue(), "", "changing engagement to Sales clears Pilot");
      assert.equal(await correction.locator('input[name="note"]').inputValue(), "Planning");
      const warning = correction.locator("[data-replacement-text]");
      await page.clock.install({ time: new Date("2026-12-18T09:03:01.000Z") });
      await page.clock.pauseAt(new Date("2026-12-18T09:03:01.000Z"));
      clock.at(9, 3, 1);

      const submitted = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        correction.locator('button[type="submit"]').click(),
      ]);
      assert.equal(submitted[0].status(), 303);
      assert.equal(submitted[0].headers()["location"], "/time");
      const snapshot = store.snapshot();
      const drafts = (snapshot.timeEntries ?? []).filter((entry) => entry.source === "timer");
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]!.minutes, 3);
      assert.equal(drafts[0]!.projectId, "project-1");
      assert.equal(snapshot.runningTimer?.clientId, "client-2");
      assert.equal(snapshot.runningTimer?.engagementId, "engagement-3");
      assert.equal(snapshot.runningTimer?.projectId, undefined);
      assert.equal(snapshot.runningTimer?.kind, "prep");
      assert.equal(snapshot.runningTimer?.note, "Planning");
    });
  });

  it("treats a submitted placement group as the selection and keeps the page placement for kind or note alone", async () => {
    const clock = controlledClock();
    const { store } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    const snapshot = store.snapshot();
    const now = new Date("2026-12-18T09:10:00.000Z");
    const render = (values: Readonly<Record<string, string>>, placement?: PlacementChoice) =>
      dialogOf(
        `<main>${renderStartTimerDialog({ snapshot, now, prefix: "case", values }, placement)}</main>`,
        "case",
      );

    const initial = render({ kind: "prep", note: "Planning" }, { projectId: "project-1" });
    assert.equal(initial.form.value("clientId"), "client-1", "kind and note alone keep the page placement's client");
    assert.equal(initial.form.value("engagementId"), "engagement-1", "kind and note alone keep its engagement");
    assert.equal(initial.form.value("projectId"), "project-1", "kind and note alone keep its project");

    const cleared = render({ clientId: "client-1", engagementId: "engagement-1", projectId: "" }, { projectId: "project-1" });
    assert.equal(cleared.form.value("projectId"), "", "an explicit empty project clears the page placement");
    assert.equal(cleared.form.value("engagementId"), "engagement-1", "the engagement of a cleared project is kept");

    const partial = render({ clientId: "client-2" }, { projectId: "project-1" });
    assert.equal(partial.form.value("clientId"), "client-2", "a partial group moves to the submitted client");
    assert.equal(partial.form.value("engagementId"), "", "an ambiguous client keeps an empty engagement for the choice");
    assert.equal(partial.form.value("projectId"), "", "an ambiguous client shows no project");
    assert.equal(
      partial.page.within(partial.section, "data-placement-prerequisite")[0]?.text ?? "",
      "Choose an engagement for South.",
      "the shared placement controls prompt for the engagement",
    );

    const engagementOnly = render({ engagementId: "engagement-2" }, { projectId: "project-1" });
    assert.equal(engagementOnly.form.value("clientId"), "client-2", "an engagement resolves its stored client");
    assert.equal(engagementOnly.form.value("engagementId"), "engagement-2", "the submitted engagement stays selected");
    assert.equal(engagementOnly.form.value("projectId"), "", "no project is inferred from the engagement");

    const projectOnly = render({ projectId: "project-2" }, { clientId: "client-1", engagementId: "engagement-1" });
    assert.equal(projectOnly.form.value("clientId"), "client-2", "a project supplies its stored client");
    assert.equal(projectOnly.form.value("projectId"), "project-2", "the submitted project stays selected");

    const identity = render(
      { clientId: "client-2", engagementId: "engagement-2", projectId: "project-2", startedAt: "2026-12-18T08:00:00.000Z" },
      undefined,
    );
    assert.equal(
      identity.form.value("startedAt"),
      "2026-12-18T09:00:00.000Z",
      "the hidden session identity is taken from the snapshot, never from a submitted value",
    );

    const escaped = render(
      { clientId: "client-2", engagementId: "engagement-2", projectId: "", kind: "prep", note: "Draft <script> & more" },
      { projectId: "project-1" },
    );
    assert.equal(escaped.form.value("note"), "Draft <script> & more", "the submitted note reads back exactly once escaped");
    assert.ok(!escaped.section.outer.includes("<script>"), "a submitted note is never markup");
  });

  it("keeps the corrected selections selected after the shared editor script initializes", async () => {
    const clock = controlledClock();
    const { store } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    const snapshot = store.snapshot();
    const now = new Date("2026-12-18T09:10:00.000Z");
    const dialogWith = (prefix: string, values: Readonly<Record<string, string>> | undefined) =>
      startTimerTrigger(prefix) + renderStartTimerDialog({ snapshot, now, prefix, values }, { projectId: "project-1" });

    const rendered = renderPage(
      "Start timer",
      dialogWith("edit", {
        clientId: "client-2",
        engagementId: "engagement-2",
        projectId: "project-2",
        kind: "prep",
        note: "Planning",
      }) +
        dialogWith("cleared", { clientId: "client-2", engagementId: "engagement-2", projectId: "" }) +
        dialogWith("partial", { clientId: "client-2" }),
      { ...layoutContextFor("/time", snapshot), editor: true },
    );

    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await serveDocument(page, rendered);

      const dialogs: readonly {
        readonly prefix: string;
        readonly selection: readonly (readonly [string, string])[];
      }[] = [
        {
          prefix: "edit",
          selection: [
            ["clientId", "client-2"],
            ["engagementId", "engagement-2"],
            ["projectId", "project-2"],
            ["kind", "prep"],
          ],
        },
        {
          prefix: "cleared",
          selection: [
            ["clientId", "client-2"],
            ["engagementId", "engagement-2"],
            ["projectId", ""],
            ["kind", "research"],
          ],
        },
        {
          prefix: "partial",
          selection: [
            ["clientId", "client-2"],
            ["engagementId", ""],
            ["projectId", ""],
            ["kind", "research"],
          ],
        },
      ];

      for (const { prefix, selection } of dialogs) {
        await page.locator(`[data-start-timer-trigger="${prefix}"]`).click();
        const dialog = page.locator(`#${prefix}-start`);
        assert.equal(await dialog.isVisible(), true, `the ${prefix} trigger opens its dialog`);
        for (const [name, value] of selection) {
          assert.equal(
            await dialog.locator(`select[name="${name}"]`).inputValue(),
            value,
            `the ${prefix} dialog keeps ${name} selected after editor initialization`,
          );
        }
        await dialog.locator("[data-start-cancel]").click();
        assert.equal(await dialog.isVisible(), false, `the ${prefix} dialog closes again`);
      }

      await page.locator('[data-start-timer-trigger="edit"]').click();
      const edit = page.locator("#edit-start");
      assert.equal(await edit.locator('input[name="note"]').inputValue(), "Planning", "the corrected note is kept");
      assert.equal(await edit.locator("[data-placement-prerequisite]").isVisible(), false, "a chosen engagement needs no prompt");
      await edit.locator("[data-start-cancel]").click();

      await page.locator('[data-start-timer-trigger="partial"]').click();
      const partial = page.locator("#partial-start");
      assert.equal(await partial.locator("[data-placement-prerequisite]").isVisible(), true, "an ambiguous client keeps its choice prompt");
      assert.equal(
        await partial.locator("[data-placement-prerequisite]").innerText(),
        "Choose an engagement for South.",
        "the prompt names the client whose engagement must be chosen",
      );
    });
  });

  it("D1: a scriptless Start timer dialog explains how to recover from an overlong session", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(33, 1); // UTC hour overflow reaches Saturday 10:01, 1441 active minutes.

    const browser = await launchChromium();
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      assert.equal(
        (await page.locator("[data-timer-clock]").first().innerText()).trim(),
        "24:01:00",
        "the running bar reads the overlong session",
      );
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      assert.equal(await dialog.isVisible(), true, "the Start timer dialog opens without JavaScript");
      const warnings = dialog.locator("[data-replacement-warning]");
      assert.equal(await warnings.count(), 1, "the dialog shows exactly one replacement callout");
      assert.equal(await warnings.first().isVisible(), true, "the callout is visible before submitting");
      const texts = warnings.first().locator("[data-replacement-text]");
      assert.equal(await texts.count(), 1, "the callout carries one text span");
      assert.equal(
        (await texts.first().innerText()).replace(/\s+/g, " ").trim(),
        RECOVERY_SENTENCE,
        "the callout explains how to recover instead of promising an invalid draft",
      );
      assert.equal(await texts.first().getAttribute("data-replacement-max-minutes"), "1440", "the overlong span names the worked-minute limit");
      assert.equal(await texts.first().getAttribute("data-replacement-recovery"), RECOVERY_SENTENCE, "the overlong span carries the recovery sentence it renders");
    } finally {
      await context.close();
      await browser.close();
    }
  });

  it("keeps the inclusive 24-hour boundary as a draft and marks both limit attributes on the text span", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(33, 0, 59); // Saturday 10:00:59 is 1440 whole active minutes, the last permitted draft.

    const page = await send(base, { path: "/time" });
    assert.equal(page.status, 200, "the Time page answers 200");
    const dialog = dialogOf(page.body);
    const texts = dialog.page.within(dialog.section, "data-replacement-text");
    assert.equal(texts.length, 1, "the boundary dialog shows one replacement text span");
    const span = texts[0]!;
    assert.equal(
      span.text,
      "Starting a new timer saves the current 1440 minutes of research as a draft.",
      "the inclusive ceiling still promises the 1440-minute research draft",
    );
    assert.equal(attrOf(span, "data-replacement-max-minutes"), "1440", "the text span names the worked-minute limit");
    assert.equal(attrOf(span, "data-replacement-recovery"), RECOVERY_SENTENCE, "the text span carries the recovery sentence");
  });

  it("D2: a scriptless Start timer correction keeps the running overlong session and shows the recovery callout twice", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await startResearch(store);
    clock.at(34, 0); // Saturday 10:00 is 1500 whole active minutes, above the 24-hour ceiling.
    const original = store.snapshot().runningTimer;
    assert.ok(original !== null && original !== undefined, "the Rollout research session is running");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger starts empty");

    const browser = await launchChromium();
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      await page.locator("[data-start-timer-trigger]").first().click();
      const dialog = page.locator("[data-start-timer-dialog]").first();
      const form = dialog.locator('form[action="/time/timer/start"]');
      await form.locator('select[name="clientId"]').selectOption("client-2");
      await form.locator('select[name="engagementId"]').selectOption("engagement-2");
      await form.locator('select[name="projectId"]').selectOption("");
      await form.locator('select[name="kind"]').selectOption("prep");
      await form.locator('input[name="note"]').fill("Planning");

      const check = async (response: { status(): number }, where: string): Promise<void> => {
        assert.equal(response.status(), 400, `${where}: the replacement is refused`);
        const correction = page.locator('[data-time-error-form="timer-start"]');
        assert.equal(await correction.count(), 1, `${where}: the refusal serves the corrected Start timer form`);
        assert.equal(await correction.isVisible(), true, `${where}: the corrected form is visible`);
        const alert = correction.locator('[role="alert"]');
        assert.equal(await alert.count(), 1, `${where}: the refusal keeps its own alert`);
        const alertText = (await alert.innerText()).replace(/\s+/g, " ").trim();
        assert.notEqual(alertText, "", `${where}: the refusal explains itself`);
        assert.notEqual(alertText, RECOVERY_SENTENCE, `${where}: the refusal alert stays separate from the replacement callout`);

        const callouts = correction.locator('[data-replacement-warning]');
        assert.equal(await callouts.count(), 1, `${where}: the correction shows exactly one replacement callout`);
        assert.equal(await callouts.first().isVisible(), true, `${where}: the replacement callout is visible`);
        assert.equal(await callouts.first().getAttribute("role"), "status", `${where}: the replacement callout is a status region`);
        const texts = callouts.first().locator("[data-replacement-text]");
        assert.equal(await texts.count(), 1, `${where}: the callout carries one text span`);
        assert.equal(
          (await texts.first().innerText()).replace(/\s+/g, " ").trim(),
          RECOVERY_SENTENCE,
          `${where}: the callout carries only the recovery sentence`,
        );

        const client = correction.locator('select[name="clientId"]');
        assert.equal(await client.inputValue(), "client-2", `${where}: South stays selected`);
        assert.equal(
          await client.locator("option:checked").evaluate((node) => (node.textContent ?? "").trim()),
          "South",
          `${where}: the client selector shows South`,
        );
        const engagement = correction.locator('select[name="engagementId"]');
        assert.equal(await engagement.inputValue(), "engagement-2", `${where}: Support stays selected`);
        assert.equal(
          await engagement.locator("option:checked").evaluate((node) => (node.textContent ?? "").trim()),
          "Support",
          `${where}: the engagement selector shows Support`,
        );
        assert.equal(await correction.locator('select[name="projectId"]').inputValue(), "", `${where}: the project stays empty`);
        assert.equal(await correction.locator('select[name="kind"]').inputValue(), "prep", `${where}: Prep stays selected`);
        assert.equal(await correction.locator('input[name="note"]').inputValue(), "Planning", `${where}: Planning stays under Note (optional)`);
        assert.equal(
          await correction.locator('input[name="startedAt"]').inputValue(),
          original!.startedAt,
          `${where}: the correction keeps the original session identity`,
        );

        assert.deepEqual(store.snapshot().runningTimer, original, `${where}: the original Rollout timer keeps running`);
        assert.equal((store.snapshot().timeEntries ?? []).length, 0, `${where}: the refusal saves nothing to the ledger`);
      };

      const refused = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        form.locator('button[type="submit"]').click(),
      ]);
      await page.waitForLoadState("load");
      await check(refused[0], "first refusal");

      const correction = page.locator('[data-time-error-form="timer-start"]');
      const retried = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/time/timer/start"),
        correction.locator('button[type="submit"]').click(),
      ]);
      await page.waitForLoadState("load");
      await check(retried[0], "unchanged retry");
    } finally {
      await context.close();
      await browser.close();
    }
  });
});

/** Serve one rendered document, its stylesheet and its trusted headers to a detached page. */
async function serveDocument(page: BrowserPage, rendered: ReturnType<typeof renderPage>): Promise<void> {
  const origin = "http://timer-replacement.test";
  await page.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({ status: 200, headers: { ...rendered.headers }, body: rendered.html });
      return;
    }
    if (path === UI_STYLESHEET_PATH) {
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/css; charset=utf-8" }, body: UI_STYLE });
      return;
    }
    if (path === "/favicon.ico") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.abort();
  });
  await page.goto(`${origin}/`, { waitUntil: "load" });
}
