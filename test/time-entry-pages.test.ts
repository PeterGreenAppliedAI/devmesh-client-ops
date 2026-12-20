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

/**
 * One store and one registered server over a shared mutable clock. The default
 * fixture seeds North with one engagement and one project; a caller that needs
 * another hierarchy seeds it before any entry exists, so the ledger stays the
 * caller's own.
 */
async function startApp(
  options: { readonly seed?: (store: Store) => Promise<void> } = {},
): Promise<{ store: Store; base: string; clock: Clock }> {
  let current = Date.parse("2026-12-18T09:00:00.000Z");
  const clock: Clock = {
    now: () => new Date(current),
    set: (instant: string) => {
      const at = Date.parse(instant);
      assert.equal(Number.isFinite(at), true, `${instant} names a real instant`);
      current = at;
    },
  };
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: clock.now }), now: clock.now });
  servers.push(server);
  if (options.seed !== undefined) {
    await options.seed(store);
    return { store, base: server.origin, clock };
  }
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

/** The server-local instant of one day in December 2026, as the canonical ISO string. */
function localInstant(hour: number, minute: number, second = 0): string {
  return new Date(2026, 11, 18, hour, minute, second).toISOString();
}

/**
 * One independent app with the visible stopped-timer draft `time-2`: a
 * `project-1` `build` timer started at 09:00:00 and stopped at 10:00:45 with
 * the description `Original`. The clock is left at the stop instant, so every
 * case reads and writes through real HTTP submissions and the shared store.
 */
async function stoppedTimerDraft(): Promise<{ store: Store; base: string; clock: Clock }> {
  const app = await startApp();
  app.clock.set(localInstant(9, 0, 0));
  const started = await send(app.base, {
    method: "POST",
    path: "/time/timer/start",
    form: { projectId: "project-1", kind: "build", startedAt: "" },
  });
  assert.equal(started.status, 303, "the timer starts");
  const startedAt = app.store.snapshot().runningTimer!.startedAt;
  app.clock.set(localInstant(10, 0, 45));
  const stopped = await send(app.base, {
    method: "POST",
    path: "/time/timer/stop",
    form: { startedAt, description: "Original" },
  });
  assert.equal(stopped.status, 303, "the timer stops into a draft");
  const draft = storedEntry(app.store, "time-2")!;
  assert.equal(draft.state, "draft", "the stopped timer is a draft");
  assert.equal(draft.source, "timer");
  assert.equal(draft.description, "Original");
  assert.equal(draft.minutes, 60);
  assert.equal(draft.startedAt, localInstant(9, 0, 0));
  assert.equal(draft.endedAt, localInstant(10, 0, 45));
  return app;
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

  it("confirms a changed timer end submitted with action=confirm and stores the corrected duration (D1)", async () => {
    const { store, base } = await stoppedTimerDraft();
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-2",
      form: {
        id: "time-2",
        endDate: "2026-12-18",
        endTime: "09:30",
        minutes: "60",
        description: "Revised",
        action: "confirm",
      },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-2")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.description, "Revised");
    assert.equal(saved.endedAt, localInstant(9, 30, 0));
    assert.equal(saved.minutes, 30);
  });

  it("keeps a changed timer end a draft submitted with action=draft (D2)", async () => {
    const { store, base } = await stoppedTimerDraft();
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-2",
      form: {
        id: "time-2",
        endDate: "2026-12-18",
        endTime: "09:40",
        minutes: "0",
        description: "Revised",
        action: "draft",
      },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-2")!;
    assert.equal(saved.state, "draft");
    assert.equal(saved.description, "Revised");
    assert.equal(saved.endedAt, localInstant(9, 40, 0));
    assert.equal(saved.minutes, 40);
  });

  it("associates invalid minutes on an unchanged end with Minutes and saves the confirmed correction (D3)", async () => {
    const { store, base } = await stoppedTimerDraft();
    const submission = {
      id: "time-2",
      endDate: "2026-12-18",
      endTime: "10:00",
      minutes: "0",
      description: "Revised",
      action: "confirm",
    };
    const before = JSON.stringify(storedEntry(store, "time-2"));
    const refused = await send(base, { method: "POST", path: "/time/time-2", form: submission });
    assert.equal(refused.status, 400, "a zero minutes control is refused when the end is unchanged");

    const page = new Page(refused.body);
    const scope = editorScope(page, "timer");
    assert.equal(attrOf(scope, "action"), "/time/time-2");
    const association = fieldAssociation(page, scope, "minutes");
    assert.equal(association.invalid, true, "the Minutes control is marked invalid");
    assert.equal(
      association.reason,
      "minutes must be a whole number of at least 1.",
      "the accessible description resolves to the visible minutes reason",
    );
    const control = (field: string) =>
      page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
    assert.equal(attrOf(control("minutes"), "value"), "0", "Minutes retains the submitted 0");
    assert.equal(attrOf(control("description"), "value"), "Revised", "the submitted description is retained");
    assert.match(alertText(page), /minutes must be a whole number of at least 1\./);
    assert.equal(
      JSON.stringify(storedEntry(store, "time-2")),
      before,
      "the stored draft keeps Original, 60 minutes and its 10:00:45 end",
    );

    const retried = await send(base, {
      method: "POST",
      path: "/time/time-2",
      form: { ...submission, minutes: "45" },
    });
    assert.equal(retried.status, 303);
    assert.equal(retried.headers.location, "/time");
    const saved = storedEntry(store, "time-2")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.description, "Revised");
    assert.equal(saved.minutes, 45);
    assert.equal(saved.endedAt, localInstant(10, 0, 45), "the original end seconds are kept");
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

  it("D1: reports a store validation refusal on the description and saves the corrected entry", async () => {
    const { store, base } = await startApp();
    const before = (store.snapshot().timeEntries ?? []).length;
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        description: "",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "a confirmed entry needs a description");

    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry");
    const association = fieldAssociation(page, scope, "description");
    assert.equal(association.invalid, true, "the Invoice description control is marked invalid");
    assert.equal(
      association.reason,
      "time entry.description must be nonblank on a confirmed entry",
      "the accessible description resolves to the visible nonblank reason",
    );
    const minutes = page
      .descendants(scope)
      .find((element) => attrOf(element, "data-field") === "minutes");
    assert.equal(attrOf(minutes, "value"), "30", "Minutes stays 30");
    assert.match(
      alertText(page),
      /nonblank on a confirmed entry/,
      "the alert explains the nonblank reason",
    );
    assert.equal((store.snapshot().timeEntries ?? []).length, before, "the refusal writes nothing");

    const corrected = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/new/time-entry") {
          await route.fulfill({ status: 400, body: refused.body, contentType: "text/html; charset=utf-8" });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.abort();
      });
      await browser.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-editor][data-mode="manual"]').first();
      await form.locator('[data-field="description"]').fill("North planning");
      const action = await form.getAttribute("action");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[name="action"][value="confirm"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return fields;
      });
      return { action, controls };
    });

    assert.equal(corrected.action, "/new/time-entry");
    const saved = await send(base, { method: "POST", path: corrected.action, form: corrected.controls });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, before + 1, "the corrected submission commits one entry");
    const entry = entries[entries.length - 1]!;
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.minutes, 30);
    assert.equal(entry.description, "North planning");
  });

  it("D2: associates a store refusal on an edited date, preserves the supplied description and saves the corrected date", async () => {
    const { store, base } = await startApp();
    await store.updateTimeEntry("time-1", { date: "2026-12-18" });
    const before = JSON.stringify(storedEntry(store, "time-1"));
    const refused = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { date: "2026-02-30", description: "Keep this" },
    });
    assert.equal(refused.status, 400, "a real calendar date is required");

    const page = new Page(refused.body);
    const scope = editorScope(page, "review");
    assert.equal(attrOf(scope, "action"), "/time/time-1");
    const association = fieldAssociation(page, scope, "date");
    assert.equal(association.invalid, true, "the Date control is marked invalid");
    assert.equal(
      association.reason,
      "time entry edit.date must be a real calendar date",
      "the accessible description resolves to the visible real-calendar-date reason",
    );
    const description = page
      .descendants(scope)
      .find((element) => attrOf(element, "data-field") === "description");
    assert.equal(attrOf(description, "value"), "Keep this", "the supplied description is retained");
    assert.match(alertText(page), /real calendar date/);
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the stored entry is unchanged");

    const corrected = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/time/time-1") {
          await route.fulfill({ status: 400, body: refused.body, contentType: "text/html; charset=utf-8" });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.abort();
      });
      await browser.goto(`${base}/time/time-1`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-editor][data-mode="review"]').first();
      await form.locator('[data-field="date"]').fill("2026-12-19");
      const action = await form.getAttribute("action");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[type="submit"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return fields;
      });
      return { action, controls };
    });

    assert.equal(corrected.action, "/time/time-1");
    const saved = await send(base, { method: "POST", path: corrected.action, form: corrected.controls });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const stored = storedEntry(store, "time-1")!;
    assert.equal(stored.date, "2026-12-19");
    assert.equal(stored.description, "Keep this");
  });

  it("replays the manual-entry correction form and commits the corrected placement through its own controls (D2)", async () => {
    const { store, base, clock } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "North" });
        await seeded.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 300, roundingRule: "quarter_hour" });
        await seeded.createProject({ engagementId: "engagement-1", name: "Launch" });
        await seeded.createProject({ engagementId: "engagement-1", name: "Review" });
      },
    });
    const before = JSON.stringify(store.snapshot());

    // D1's parser refusal, read before the server renders it.
    let refusal: FormError | undefined;
    await assert.rejects(
      () =>
        postRoute(store, clock, "/new/time-entry", {
          projectId: "project-1",
          date: "2026-12-18",
          minutes: "0",
          kind: "prep",
          type: "billable",
          description: "Planning",
          rate: "80",
          action: "confirm",
        }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        refusal = error;
        return true;
      },
    );
    assert.equal(refusal!.action, "/new/time-entry");
    const corrected = readForm(renderFormError(refusal!));
    assert.equal(corrected.action, "/new/time-entry", "the shared form posts at the manual-entry destination");
    assert.equal(corrected.value("projectId"), "project-1");
    assert.deepEqual(
      corrected.control("projectId")!.choices.map((choice) => [choice.value, choice.label]),
      [["", "Choose a project"], ["project-1", "Launch"], ["project-2", "Review"]],
    );
    assert.deepEqual(
      corrected.control("clientId")!.choices.map((choice) => [choice.value, choice.label]),
      [["", "Choose a client"], ["client-1", "North"]],
    );
    assert.deepEqual(
      corrected.control("engagementId")!.choices.map((choice) => [choice.value, choice.label]),
      [["", "Choose an engagement"], ["engagement-1", "Build"]],
    );
    assert.equal(corrected.value("minutes"), "0");
    assert.equal(corrected.control("action")!.hidden, true);
    assert.equal(corrected.value("action"), "confirm");
    assert.equal(JSON.stringify(store.snapshot()), before, "reading the refusal writes nothing");

    // Choosing Review and 30 minutes, then submitting the form's own controls.
    const reply = await send(base, {
      method: "POST",
      path: corrected.action,
      form: { ...corrected.values, projectId: "project-2", minutes: "30" },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "exactly one manual entry is committed");
    const saved = entries[0];
    assert.equal(saved.id, "time-1");
    assert.equal(saved.source, "manual");
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.clientId, "client-1");
    assert.equal(saved.engagementId, "engagement-1");
    assert.equal(saved.projectId, "project-2");
    assert.equal(saved.date, "2026-12-18");
    assert.equal(saved.minutes, 30);
    assert.equal(saved.kind, "prep");
    assert.equal(saved.type, "billable");
    assert.equal(saved.description, "Planning");
    assert.equal(saved.rate, 80);
  });

  it("initializes the submitted placement chain in the browser and saves the corrected chain (D3)", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "North" });
        await seeded.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createClient({ name: "South" });
        await seeded.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createProject({ engagementId: "engagement-2", name: "Pilot" });
        await seeded.createProject({ engagementId: "engagement-2", name: "Review" });
      },
    });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        description: "",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "a confirmed entry needs a description");

    const initialized = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/new/time-entry") {
          await route.fulfill({ status: 400, body: refused.body, contentType: "text/html; charset=utf-8" });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.abort();
      });
      await page.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = page.locator("[data-time-editor]").first();
      const selectedChain = await form.evaluate((root) => {
        const pick = (name: string) => {
          const select = root.querySelector(`[data-placement-select="${name}"]`) as HTMLSelectElement | null;
          if (select === null) return "";
          const chosen = select.options[select.selectedIndex];
          return chosen === undefined ? "" : chosen.textContent ?? "";
        };
        return [pick("client"), pick("engagement"), pick("project")];
      });
      const review = form.locator('[data-placement-select="project"] option', { hasText: "Review" }).first();
      const reviewSelectable = await review.evaluate(
        (option: HTMLOptionElement) => !option.disabled && !option.hidden && option.value === "project-2",
      );
      await form.locator('[data-field="description"]').fill("Pilot review");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[value="confirm"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return fields;
      });
      return { selectedChain, reviewSelectable, controls };
    });

    assert.deepEqual(initialized.selectedChain, ["South", "Support", "Pilot"]);
    assert.equal(initialized.reviewSelectable, true, "Review is selectable for an explicit engagement choice");
    assert.equal(initialized.controls.projectId, "project-1");

    const saved = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: initialized.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entry = storedEntry(store, "time-1")!;
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.clientId, "client-2");
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.projectId, "project-1");
    assert.equal(entry.description, "Pilot review");
  });

  it("restores an engagement-only correction and keeps an explicit rate through initialization", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "North" });
        await seeded.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 300, roundingRule: "quarter_hour" });
        await seeded.createProject({ engagementId: "engagement-1", name: "Launch" });
      },
    });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "0",
        kind: "prep",
        description: "Engagement only",
        rate: "80",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400);
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the parser refusal writes nothing");

    const restored = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.route(`${base}/**`, async (route) => {
        if (new URL(route.request().url()).pathname === "/new/time-entry") {
          await route.fulfill({ status: 400, body: refused.body, contentType: "text/html; charset=utf-8" });
          return;
        }
        if (new URL(route.request().url()).pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.abort();
      });
      await page.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = page.locator("[data-time-editor]").first();
      const pick = async (name: string) => await form.locator(`[data-placement-select="${name}"]`).inputValue();
      return {
        client: await pick("client"),
        engagement: await pick("engagement"),
        project: await pick("project"),
        rate: await form.locator('[data-rate-input]').inputValue(),
        minutes: await form.locator('[data-field="minutes"]').inputValue(),
      };
    });

    assert.equal(restored.client, "client-1", "the engagement alone resolves its stored client");
    assert.equal(restored.engagement, "engagement-1");
    assert.equal(restored.project, "", "no project was supplied, so none is invented");
    assert.equal(restored.rate, "80", "the explicit submitted rate survives initialization");
    assert.equal(restored.minutes, "0", "the submitted minutes are restored");

    const saved = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        description: "Engagement only",
        rate: "80",
        action: "draft",
      },
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entry = storedEntry(store, "time-1")!;
    assert.equal(entry.clientId, "client-1");
    assert.equal(entry.engagementId, "engagement-1");
    assert.equal(entry.projectId, undefined);
    assert.equal(entry.rate, 80);
    assert.equal(entry.state, "draft");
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

/** The one corrected editor form the refusal serves, isolated by its data mode. */
function editorScope(page: Page, mode: "manual" | "timer" | "review" | "settings"): PageElement {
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

/** The one alert the refusal shows, as a person reads it. */
function alertText(page: Page): string {
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return visibleText(alerts[0]);
}
