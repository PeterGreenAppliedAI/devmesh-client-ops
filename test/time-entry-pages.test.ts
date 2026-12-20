/**
 * The two dedicated Time entry pages: `/new/time-entry` (Log time) and the
 * committed `/time/time-N` review page, driven through a registered server, a
 * real temporary store and one shared mutable clock.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FormError, renderFormError } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { timeRoutes } from "../src/time-routes.ts";
import { openStore, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";
import { readForm } from "./form-page.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-entry-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Collapse one raw response's headers into single flat values for replay. */
function flatHeaders(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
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
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: flatHeaders(res.headers),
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
  set(instant: string): void;
}

/** One store and one registered server over a shared mutable clock. */
async function startApp(): Promise<{ store: Store; base: string; clock: Clock }> {
  let current = Date.parse("2026-12-18T09:00:00.000Z");
  const clock: Clock = {
    now: () => new Date(current),
    set: (instant: string) => {
      current = Date.parse(instant);
    },
  };
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: clock.now }), now: clock.now });
  servers.push(server);
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", date: "2026-12-14",
    minutes: 30, kind: "prep", type: "billable", description: "North planning", state: "confirmed",
  });
  return { store, base: server.origin, clock };
}

/** One stored entry read through the store snapshot, if it is there. */
function storedEntry(store: Store, id: string) {
  return (store.snapshot().timeEntries ?? []).find((entry) => entry.id === id);
}

/**
 * Call the matched POST route for one path against the same store and clock the
 * registered server uses, so a parser refusal can be read before HTTP renders it.
 */
async function postRoute(
  store: Store,
  clock: Clock,
  path: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const table = timeRoutes(store, { now: clock.now });
  const matched = table.match(path);
  assert.notEqual(matched, null, `expected ${path} to match`);
  const route = table.route(matched!, "POST");
  assert.notEqual(route, undefined, `expected a POST route on ${path}`);
  return route!.render({
    method: "POST",
    path,
    origin: "http://127.0.0.1:3000",
    form: fields,
    file: null,
  });
}

/** Serve one rendered application response in the live browser fixture. */
async function openLive(page: BrowserPage, origin: string, path: string): Promise<void> {
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === path) {
      const reply = await send(origin, { path });
      await route.fulfill({ status: reply.status, headers: { ...reply.headers }, body: reply.body });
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
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
}

describe("the dedicated Time entry pages", () => {
  it("renders the Log time page with the shared shell, one heading and the editor script", async () => {
    const { base } = await startApp();
    const page = await send(base, { path: "/new/time-entry" });
    assert.equal(page.status, 200);
    assert.match(page.body, /<h1>Log time<\/h1>/);
    assert.match(page.body, /data-time-editor/);
    assert.match(page.body, /data-mode="manual"/);
    assert.match(page.body, /action="\/new\/time-entry"/);
    assert.match(page.body, /name="action" value="confirm"/);
    assert.match(page.body, /name="action" value="draft"/);
    assert.match(page.body, /data-preview-minutes/);
    assert.match(page.body, /data-preview-amount/);
    assert.match(page.body, /data-placement-select="client"/);
    assert.match(page.body, /data-priced|data-preview-rule/);
    assert.match(page.body, /Drafts stay out of invoice totals\./);
    assert.match(String(page.headers["content-security-policy"]), /scr/i);
    assert.ok(page.body.includes("Back to Time"), "the heading links back to Time");
  });

  it("confirms a manual entry and redirects to the Time ledger", async () => {
    const { store, base } = await startApp();
    const reply = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: "50",
        kind: "prep", type: "billable", description: "Prepare the workshop agenda", rate: "100", action: "confirm",
      },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = (store.snapshot().timeEntries ?? []).find((entry) => entry.description === "Prepare the workshop agenda");
    assert.ok(saved !== undefined, "the entry is saved");
    assert.equal(saved!.state, "confirmed");
    assert.equal(saved!.minutes, 50);
    assert.equal(saved!.rate, 100);
  });

  it("saves a manual draft with its rate override leaving the engagement unchanged", async () => {
    const { store, base } = await startApp();
    const before = store.snapshot().engagements.find((engagement) => engagement.id === "engagement-1")!.hourlyRate;
    const reply = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: "60",
        kind: "research", type: "billable", description: "Draft research", rate: "80", action: "draft",
      },
    });
    assert.equal(reply.status, 303);
    const saved = (store.snapshot().timeEntries ?? []).find((entry) => entry.description === "Draft research");
    assert.equal(saved?.state, "draft");
    assert.equal(saved?.rate, 80);
    assert.equal(store.snapshot().engagements.find((engagement) => engagement.id === "engagement-1")!.hourlyRate, before);
  });

  it("stops a project-1 timer at 09:42 into a review page at /time/time-N and shows it unbilled once confirmed", async () => {
    const { store, base, clock } = await startApp();
    await send(base, { method: "POST", path: "/time/timer/start", form: { projectId: "project-1", kind: "build", note: "Research navigation", startedAt: "" } });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T09:42:00.000Z");
    const stopped = await send(base, { method: "POST", path: "/time/timer/stop", form: { startedAt } });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.location, "/time/time-2", "the stop opens the committed entry's page");

    const review = await send(base, { path: "/time/time-2" });
    assert.equal(review.status, 200);
    assert.match(review.body, /<h1>Review time entry<\/h1>/);
    assert.match(review.body, /Timer stopped/);
    assert.match(review.body, /data-start-time/);
    assert.match(review.body, /data-end-time/);
    assert.match(review.body, /data-saved-scope/);
    assert.match(review.body, /disabled/);
    assert.match(review.body, /data-preview-hours/);
    assert.match(review.body, /name="state" value="confirmed"/);
    assert.match(review.body, /name="state" value="draft"/);
    assert.match(review.body, /action="\/time\/time-2"/);

    // Moving the end to 09:30 and confirming saves 30 minutes, 0.5 h, $50.
    const confirmed = await send(base, {
      method: "POST",
      path: "/time/time-2",
      form: { id: "time-2", endTime: "09:30", endDate: "2026-12-18", description: "Research navigation", state: "confirmed" },
    });
    assert.equal(confirmed.status, 303);
    assert.equal(confirmed.headers.location, "/time");
    const saved = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-2")!;
    assert.equal(saved.minutes, 30);
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.description, "Research navigation");
    const ledger = await send(base, { path: "/time" });
    assert.match(ledger.body, /data-unbilled-entry="time-2"/);
  });

  it("refuses a corrected end before the start and preserves the submitted values and unchanged draft", async () => {
    const { store, base, clock } = await startApp();
    await send(base, { method: "POST", path: "/time/timer/start", form: { projectId: "project-1", kind: "research", startedAt: "" } });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T09:42:00.000Z");
    await send(base, { method: "POST", path: "/time/timer/stop", form: { startedAt } });
    const before = JSON.stringify(store.snapshot());
    const refused = await send(base, {
      method: "POST",
      path: "/time/time-2",
      form: { id: "time-2", endTime: "08:00", endDate: "2026-12-18", description: "Kept text", state: "confirmed" },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /data-time-editor/);
    assert.match(refused.body, /value="Kept text"/);
    assert.match(refused.body, /action="\/time\/time-2"/);
    assert.match(refused.body, /Review time entry/);
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused correction changes nothing");
  });

  it("serves the locked-entry panel for an invoiced entry and refuses absent or archived ids", async () => {
    const { store, base } = await startApp();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", date: "2026-12-15", minutes: 45,
      kind: "prep", description: "Invoiced", state: "confirmed",
    });
    const invoice = await store.setTimeEntriesInvoice(["time-2"], "DEMO-1", undefined).catch(() => undefined);
    void invoice;
    const snapshot = store.snapshot();
    const locked = (snapshot.timeEntries ?? []).find((entry) => entry.id === "time-2")!;
    assert.notEqual(locked.invoiceNumber, "");
    const lockedPage = await send(base, { path: "/time/time-2" });
    assert.equal(lockedPage.status, 200);
    assert.match(lockedPage.body, /data-invoice-number>DEMO-1</);
    assert.match(lockedPage.body, /action="\/time\/time-2\/clear-invoice"/);
    assert.equal(lockedPage.body.includes("Save changes"), false, "no editable action is offered");

    const archivedClient = await store.createClient({ name: "Gone" });
    await store.createEngagement({ clientId: archivedClient.id, name: "Old", hourlyRate: 100, roundingRule: "quarter_hour" });
    await store.createTimeEntry({
      clientId: archivedClient.id, engagementId: "engagement-2", date: "2026-12-15", minutes: 45,
      kind: "prep", description: "Hidden", state: "confirmed",
    });
    await store.setArchived("client", archivedClient.id, true);

    assert.equal((await send(base, { path: "/time/time-99" })).status, 404, "an absent entry is missing");
    assert.equal((await send(base, { path: "/time/time-3" })).status, 404, "an archived entry is missing");
    assert.equal(
      (await send(base, { method: "POST", path: "/time/time-99", form: { minutes: "20" } })).status,
      404,
      "a POST to an absent entry is missing before its fields are read",
    );
    assert.equal(
      (await send(base, { method: "POST", path: "/time/time-3", form: { minutes: "20" } })).status,
      404,
      "a POST to an archived entry is missing",
    );
  });

  it("renders the ordinary unlocked edit page and returns to the ledger after an edit", async () => {
    const { store, base } = await startApp();
    const page = await send(base, { path: "/time/time-1" });
    assert.equal(page.status, 200);
    assert.match(page.body, /<h1>Edit time entry<\/h1>/);
    assert.match(page.body, /action="\/time\/time-1"/);
    assert.match(page.body, /value="North planning"/);
    const edited = await send(base, { method: "POST", path: "/time/time-1", form: { id: "time-1", minutes: "45", description: "Changed" } });
    assert.equal(edited.status, 303);
    assert.equal(edited.headers.location, "/time");
    assert.equal((store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1")!.minutes, 45);
  });

  it("replays the shared correction form of a refused partial edit at its own destination", async () => {
    const { store, base, clock } = await startApp();
    await store.createTimeEntry({
      clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", date: "2026-12-18",
      minutes: 30, kind: "prep", type: "billable", description: "Draft two", state: "draft",
    });
    const timeOneBefore = JSON.stringify(storedEntry(store, "time-1"));
    // The route's own refusal, read before the server renders it.
    let refusal: FormError | undefined;
    await assert.rejects(
      () => postRoute(store, clock, "/time/time-2", { minutes: "0", description: "Kept" }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        refusal = error;
        return true;
      },
    );
    assert.equal(refusal!.action, "/time/time-2");
    const corrected = readForm(renderFormError(refusal!));
    assert.equal(corrected.action, "/time/time-2", "the shared form posts at the entry it corrects");

    const reply = await send(base, {
      method: "POST",
      path: corrected.action,
      form: { ...corrected.values, minutes: "45" },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-2")!;
    assert.equal(saved.minutes, 45);
    assert.equal(saved.state, "draft");
    assert.equal(saved.date, "2026-12-18");
    assert.equal(saved.description, "Kept");
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), timeOneBefore, "the other entry is untouched");
  });

  it("refuses an invalid rate in the saved-entry editor and saves the corrected rate", async () => {
    const { store, base } = await startApp();
    const refused = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", rate: "-1", description: "Workshop" },
    });
    assert.equal(refused.status, 400);

    const edited = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.setContent(refused.body);
      const scope = page.locator('form[data-time-editor][data-mode="review"]');
      const form = scope.first();
      const rate = form.locator('[data-field="rate"]');
      const refusal = await form.locator('[data-field-error="rate"]').innerText();
      const action = await form.getAttribute("action");
      const rateShown = await rate.inputValue();
      const description = await form.locator('[data-field="description"]').inputValue();
      const save = form.getByRole("button", { name: "Save changes" });
      const saveVisible = await save.isVisible();
      await rate.fill("80");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[type="submit"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return fields;
      });
      return { refusal, action, rateShown, description, saveVisible, controls };
    });

    assert.match(edited.refusal, /rate must be a nonnegative dollar amount/);
    assert.equal(edited.rateShown, "-1");
    assert.equal(edited.description, "Workshop", "the submitted description is retained");
    assert.equal(edited.action, "/time/time-1");
    assert.equal(edited.saveVisible, true);
    assert.equal(edited.controls.rate, "80");

    const saved = await send(base, { method: "POST", path: edited.action, form: edited.controls });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const stored = storedEntry(store, "time-1")!;
    assert.equal(stored.rate, 80);
    assert.equal(stored.description, "Workshop");
  });

  it("shows the populated review page with its disabled saved scope in a live browser", async () => {
    const { store, base, clock } = await startApp();
    await send(base, { method: "POST", path: "/time/timer/start", form: { projectId: "project-1", kind: "research", startedAt: "" } });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T09:42:00.000Z");
    await send(base, { method: "POST", path: "/time/timer/stop", form: { startedAt } });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, base, "/time/time-2");
      assert.equal(await browser.locator("h1").innerText(), "Review time entry");
      assert.equal(await browser.locator("[data-saved-placement='client']").isDisabled(), true, "the stored client is not editable");
      assert.equal(await browser.locator("[data-saved-placement='engagement']").isDisabled(), true);
      assert.equal(await browser.locator("[data-start-time]").inputValue(), "09:00");
      assert.equal(await browser.locator("[data-end-time]").inputValue(), "09:42");
      assert.equal(await browser.getByRole("button", { name: "Confirm entry" }).isVisible(), true);
      assert.equal(await browser.getByRole("button", { name: "Save draft" }).isVisible(), true);
      assert.equal(await browser.locator("[data-preview-hours]").first().innerText(), "0.75 h");
    });
  });
});
