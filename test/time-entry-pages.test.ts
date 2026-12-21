/**
 * The two dedicated Time entry pages: `/new/time-entry` (Log time) and the
 * committed `/time/time-N` review page, driven through a registered server, a
 * real temporary store and one shared mutable clock.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { VIEWPORT_HEIGHT, launchChromium, withDetachedPage, type BrowserPage } from "./browser-styles.ts";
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
 * The one app a fixture starts: its store, registered server, shared clock and
 * the temporary directory the store was opened in, so a caller can close both
 * and reopen the same workspace without seeding it again.
 */
interface App {
  readonly store: Store;
  readonly base: string;
  readonly clock: Clock;
  readonly directory: string;
  readonly server: StartedServer;
}

/** A mutable clock over one shared instant, defaulting to the fixture start. */
function sharedClock(start = "2026-12-18T09:00:00.000Z"): Clock {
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

/**
 * One store and one registered server over a shared mutable clock. The default
 * fixture seeds North with one engagement and one project; a caller that needs
 * another hierarchy seeds it before any entry exists, so the ledger stays the
 * caller's own. Reopening an existing directory reuses its own clock and keeps
 * whatever the directory already holds, seeding nothing.
 */
async function startApp(
  options: {
    readonly seed?: (store: Store) => Promise<void>;
    readonly directory?: string;
    readonly clock?: Clock;
  } = {},
): Promise<App> {
  const clock = options.clock ?? sharedClock();
  const directory = options.directory ?? tempDir();
  const store = await openStore(directory, { now: clock.now });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: clock.now }), now: clock.now });
  servers.push(server);
  const app = { store, base: server.origin, clock, directory, server };
  if (options.directory !== undefined) return app;
  if (options.seed !== undefined) {
    await options.seed(store);
    return app;
  }
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", date: "2026-12-14",
    minutes: 30, kind: "prep", type: "billable", description: "North planning", state: "confirmed",
  });
  return app;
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
 * One independent app with the correction site and a stopped-timer draft
 * `time-1` started at local 09:00:ss and stopped at local 10:00:45 with the
 * description `Original`. The clock is left at the stop instant.
 */
async function stoppedTimerWithStart(
  startSecond: number,
): Promise<App> {
  const app = await startApp({ seed: seedCorrectionSite });
  app.clock.set(localInstant(9, 0, startSecond));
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
  const draft = storedEntry(app.store, "time-1")!;
  assert.equal(draft.state, "draft", "the stopped timer is a draft");
  assert.equal(draft.source, "timer");
  assert.equal(draft.description, "Original");
  assert.equal(draft.rate, 100, "the copied hourly rate comes from the engagement");
  assert.equal(draft.roundingRule, "quarter_hour", "the copied rounding rule comes from the engagement");
  assert.equal(draft.startedAt, localInstant(9, 0, startSecond));
  assert.equal(draft.endedAt, localInstant(10, 0, 45));
  assert.equal(draft.minutes, 60);
  return app;
}

/** What the open timer editor shows the person after the fixed script ran. */
interface BrowserTimerState {
  readonly minutes: string;
  readonly minutesDisabled: boolean;
  readonly previewMinutes: string;
  readonly previewHours: string;
  readonly previewAmount: string;
  readonly noteHidden: boolean;
  readonly warningHidden: boolean;
  readonly endTime: string;
  readonly endDate: string;
  readonly startOffset: string;
}

/** Read the open timer editor through its data hooks and the browser's own state. */
async function readTimer(page: BrowserPage): Promise<BrowserTimerState> {
  const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
  return await form.evaluate((node) => {
    const root = node as HTMLFormElement;
    const text = (selector: string) =>
      (root.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
    const minutes = root.querySelector('[data-field="minutes"]') as HTMLInputElement | null;
    const note = root.querySelector("[data-correction-note]") as HTMLElement | null;
    const warning = root.querySelector("[data-timer-warning]") as HTMLElement | null;
    const session = root.querySelector("[data-timer-session]");
    return {
      minutes: minutes === null ? "" : minutes.value,
      minutesDisabled: minutes === null ? false : minutes.disabled,
      previewMinutes: text("[data-preview-minutes]"),
      previewHours: text("[data-preview-hours]"),
      previewAmount: text("[data-preview-amount]"),
      noteHidden: note === null ? true : note.hidden,
      warningHidden: warning === null ? true : warning.hidden,
      endTime: (root.querySelector("[data-end-time]") as HTMLInputElement | null)?.value ?? "",
      endDate: (root.querySelector("[data-end-date]") as HTMLInputElement | null)?.value ?? "",
      startOffset: session?.getAttribute("data-start-offset-ms") ?? "",
    };
  });
}

/** Serialize the open timer editor as a browser submits it, choosing its confirmation button. */
async function serializeTimer(
  page: BrowserPage,
  state: "confirmed" | "draft",
): Promise<{ readonly action: string; readonly controls: Record<string, string> }> {
  const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
  return await form.evaluate((node, chosen) => {
    const element = node as HTMLFormElement;
    const submitter = element.querySelector(
      `button[name="state"][value="${chosen}"]`,
    ) as HTMLButtonElement | null;
    const data = new FormData(element, submitter ?? undefined);
    const controls: Record<string, string> = {};
    for (const [name, value] of data.entries()) {
      if (typeof value === "string") controls[name] = value;
    }
    return { action: element.getAttribute("action") ?? "", controls };
  }, state);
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

/** Serve one actual `/new/time-entry` response body in the live browser fixture. */
async function openRendered(page: BrowserPage, origin: string, body: string, status = 400): Promise<void> {
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/new/time-entry") {
      await route.fulfill({ status, contentType: "text/html; charset=utf-8", body });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
      return;
    }
    if (url.pathname === "/favicon.ico") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.abort();
  });
  await page.goto(`${origin}/new/time-entry`, { waitUntil: "load" });
}

/** One option as a person sees it in a placement selector. */
interface BrowserPlacementOption {
  readonly value: string;
  readonly label: string;
  readonly selectable: boolean;
}

/** What the open manual editor shows the person after the fixed script ran. */
interface BrowserEditorState {
  readonly action: string;
  readonly selected: Readonly<Record<string, string>>;
  readonly labels: Readonly<Record<string, string>>;
  readonly engagements: readonly BrowserPlacementOption[];
  readonly projects: readonly BrowserPlacementOption[];
  readonly fieldErrors: readonly string[];
  readonly engagementReason: string;
  readonly projectReason: string;
  readonly alert: string;
  readonly rate: string;
  readonly minutes: string;
  readonly rule: string;
  /** The correction-only hidden engagement context: its submitted value, empty when absent. */
  readonly pendingEngagementId: string;
}

/** Read the open manual editor through the browser's own DOM and accessibility links. */
async function readEditor(page: BrowserPage): Promise<BrowserEditorState> {
  const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
  return await form.evaluate((node) => {
    const root = node as HTMLFormElement;
    const selectOf = (key: string) =>
      root.querySelector(`[data-placement-select="${key}"]`) as HTMLSelectElement | null;
    const selected: Record<string, string> = {};
    const labels: Record<string, string> = {};
    for (const key of ["client", "engagement", "project"]) {
      const element = selectOf(key);
      selected[key] = element === null ? "" : element.value;
      labels[key] = element === null ? "" : (element.selectedOptions[0]?.textContent ?? "").trim();
    }
    const optionsOf = (key: string) => {
      const select = selectOf(key);
      return select === null
        ? []
        : Array.from(select.options).map((option) => ({
            value: option.value,
            label: (option.textContent ?? "").trim(),
            selectable: !option.disabled && !option.hidden,
          }));
    };
    const projects = optionsOf("project");
    const engagements = optionsOf("engagement");
    const fieldErrors = Array.from(root.querySelectorAll("[data-field-error]")).map((element) =>
      (element.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    const reasonOf = (name: string) => {
      const control = root.querySelector(`[name="${name}"]`);
      const tokens = (control?.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((token) => token !== "");
      return tokens
        .map((token) => (root.querySelector(`#${CSS.escape(token)}`)?.textContent ?? ""))
        .map((text) => text.replace(/\s+/g, " ").trim())
        .filter((text) => text !== "")
        .join(" ");
    };
    const projectReason = reasonOf("projectId");
    const engagementReason = reasonOf("engagementId");
    const alert = (root.querySelector('[role="alert"]')?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const rate = (root.querySelector('[name="rate"]') as HTMLInputElement | null)?.value ?? "";
    const minutes = (root.querySelector('[data-field="minutes"]') as HTMLInputElement | null)?.value ?? "";
    const rule = (root.querySelector("[data-preview-rule]")?.textContent ?? "").replace(/\s+/g, " ").trim();
    const pendingEngagementId =
      (root.querySelector('input[name="pendingEngagementId"]') as HTMLInputElement | null)?.value ?? "";
    return {
      action: root.getAttribute("action") ?? "",
      selected,
      labels,
      engagements,
      projects,
      fieldErrors,
      engagementReason,
      projectReason,
      alert,
      rate,
      minutes,
      rule,
      pendingEngagementId,
    };
  });
}

/** Serialize the open editor exactly as a browser submits it, choosing its action button. */
async function serializeEditor(
  page: BrowserPage,
  action: "confirm" | "draft",
): Promise<{ readonly action: string; readonly controls: Record<string, string> }> {
  const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
  return await form.evaluate((node, chosen) => {
    const element = node as HTMLFormElement;
    const submitter = element.querySelector(
      `button[name="action"][value="${chosen}"]`,
    ) as HTMLButtonElement | null;
    const data = new FormData(element, submitter ?? undefined);
    const controls: Record<string, string> = {};
    for (const [name, value] of data.entries()) {
      if (typeof value === "string") controls[name] = value;
    }
    return { action: element.getAttribute("action") ?? "", controls };
  }, action);
}

/** The rendered option list of one placement select, in the order offered. */
function placementOptionsOf(
  page: Page,
  scope: PageElement,
  key: string,
): readonly { readonly value: string; readonly label: string; readonly selectable: boolean }[] {
  const select = page
    .descendants(scope)
    .find((element) => attrOf(element, "data-placement-select") === key);
  assert.ok(select !== undefined, `the editor shows the ${key} selector`);
  return page.descendants(select).map((option) => ({
    value: attrOf(option, "value"),
    label: visibleText(option),
    selectable:
      !option.attrs.some((entry) => entry.name === "disabled") &&
      !option.attrs.some((entry) => entry.name === "hidden"),
  }));
}

/** The value a placement selector submits and the words it shows as chosen. */
function placementChoice(
  page: Page,
  scope: PageElement,
  key: string,
): { readonly value: string; readonly label: string } {
  const select = page
    .descendants(scope)
    .find((element) => attrOf(element, "data-placement-select") === key);
  assert.ok(select !== undefined, `the editor shows the ${key} selector`);
  const chosen = page
    .descendants(select)
    .find((option) => option.attrs.some((entry) => entry.name === "selected"));
  return {
    value: attrOf(chosen, "value"),
    label: visibleText(chosen),
  };
}

/** One named control's visible value, arithmetic and accessible reason. */
function namedControl(
  page: Page,
  scope: PageElement,
  name: string,
): { readonly value: string; readonly invalid: boolean; readonly reason: string } {
  const control = page.descendants(scope).find((element) => attrOf(element, "name") === name);
  assert.ok(control !== undefined, `the editor shows a ${name} control`);
  const tokens = attrOf(control, "aria-describedby")
    .split(/\s+/)
    .filter((token) => token !== "");
  const reason = tokens
    .map((token) => visibleText(page.byId(token)))
    .filter((text) => text !== "")
    .join(" ");
  return {
    value: attrOf(control, "value"),
    invalid: attrOf(control, "aria-invalid") === "true",
    reason,
  };
}

/**
 * The example hierarchy of the manual-correction regressions: Northwind
 * Advisory first with Spring Planning Review, its hourly rate and rounding
 * rule, then its two projects in stored order, leaving the ledger empty.
 */
async function seedCorrectionSite(seeded: Store): Promise<void> {
  await seeded.createClient({ name: "Northwind Advisory" });
  await seeded.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await seeded.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  await seeded.createProject({ engagementId: "engagement-1", name: "Review" });
}

/**
 * The example hierarchy of the archived-engagement regressions: Northwind
 * Advisory with Spring Planning Review (engagement-1, $100, quarter hour),
 * Annual Advisory Retainer (engagement-2, $200, half hour) and the two projects
 * of engagement-1, leaving the ledger empty.
 */
async function seedRetainerSite(seeded: Store): Promise<void> {
  await seedCorrectionSite(seeded);
  await seeded.createEngagement({
    clientId: "client-1",
    name: "Annual Advisory Retainer",
    hourlyRate: 200,
    roundingRule: "half_hour",
  });
}

/**
 * The retainer hierarchy with Retainer Review (project-3) under Annual Advisory
 * Retainer, so an archived engagement and project together still offer a
 * selectable replacement pair on the first correction.
 */
async function seedReplacementSite(seeded: Store): Promise<void> {
  await seedRetainerSite(seeded);
  await seeded.createProject({ engagementId: "engagement-2", name: "Retainer Review" });
}

/**
 * Run one callback against a fresh browser page with JavaScript disabled, so
 * every control, option and submitter is the browser's own successful-control
 * behavior rather than the page script's.
 */
async function withScriptlessPage<T>(callback: (page: BrowserPage) => Promise<T> | T): Promise<T> {
  const browser = await launchChromium();
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 1366, height: VIEWPORT_HEIGHT },
  });
  try {
    const page = await context.newPage();
    await page.setContent("<!doctype html><html lang=\"en\"><head><title>scriptless</title></head><body></body></html>");
    return await callback(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

/**
 * The example hierarchy of the second-client placement regressions: North with
 * Build ($100, quarter hour), then South with Advisory ($120, quarter hour) and
 * Support ($200, half hour), then Pilot under Support, leaving the ledger empty.
 */
async function seedSecondClientSite(seeded: Store): Promise<void> {
  await seeded.createClient({ name: "North" });
  await seeded.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await seeded.createClient({ name: "South" });
  await seeded.createEngagement({ clientId: "client-2", name: "Advisory", hourlyRate: 120, roundingRule: "quarter_hour" });
  await seeded.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 200, roundingRule: "half_hour" });
  await seeded.createProject({ engagementId: "engagement-3", name: "Pilot" });
}

/** One refused manual correction carrying the shared fields and one placement field. */
function secondClientCorrection(placement: Record<string, string>): Record<string, string> {
  return {
    ...placement,
    date: "2026-12-18",
    minutes: "0",
    kind: "prep",
    type: "billable",
    description: "Planning",
    action: "confirm",
  };
}

/** The one Entry amount card the refusal serves. */
function amountCardScope(page: Page): PageElement {
  const matches = page.elements.filter((element) => attrOf(element, "aria-label") === "Entry amount");
  assert.equal(matches.length, 1, "the editor serves one Entry amount card");
  return matches[0]!;
}

/** The anchors the server rendered inside the Entry amount card, in order. */
function amountCardLinks(page: Page, scope: PageElement): readonly PageElement[] {
  return page.descendants(scope).filter((element) => element.tag === "a");
}

/** What the open Entry amount card shows after the fixed script ran. */
interface BrowserAmountState {
  readonly minutes: string;
  readonly hours: string;
  readonly rule: string;
  readonly rate: string;
  readonly multiplier: string;
  readonly amount: string;
  readonly state: string;
  readonly source: string;
  readonly sourceVisible: boolean;
  readonly links: readonly { readonly name: string; readonly href: string; readonly visible: boolean }[];
}

/** Read the open Entry amount card through its data hooks, rate control and links. */
async function readAmountCard(page: BrowserPage): Promise<BrowserAmountState> {
  const card = page.locator('aside[aria-label="Entry amount"]').first();
  return await card.evaluate((node) => {
    const root = node as HTMLElement;
    const text = (selector: string) =>
      (root.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
    const rateInput = root.querySelector("[data-rate-input]") as HTMLInputElement | null;
    const sourceNode = root.querySelector("[data-rate-source]");
    const source = sourceNode === null ? "" : (sourceNode as HTMLElement).innerText.replace(/\s+/g, " ").trim();
    const links = Array.from(root.querySelectorAll("a")).map((anchor) => ({
      name: (anchor.textContent ?? "").trim(),
      href: anchor.getAttribute("href") ?? "",
      visible: !anchor.hidden && anchor.getClientRects().length > 0,
    }));
    return {
      minutes: text("[data-preview-minutes]"),
      hours: text("[data-preview-hours]"),
      rule: text("[data-preview-rule]"),
      rate: rateInput === null ? "" : rateInput.value,
      multiplier: text("[data-preview-multiplier]"),
      amount: text("[data-preview-amount]"),
      state: root.querySelector("[data-preview-amount]")?.getAttribute("data-state") ?? "",
      source,
      sourceVisible: sourceNode !== null && sourceNode.getClientRects().length > 0,
      links,
    };
  });
}

/** The reason and remedy an archived submitted engagement reports, verbatim. */
const UNAVAILABLE_ENGAGEMENT_REASON =
  "Spring Planning Review is unavailable. Choose another engagement.";

/**
 * One refused archived-engagement correction produced through the real GET
 * response: Spring Planning Review is chosen in the browser, the engagement is
 * archived, and the editor's own controls are posted with zero minutes.
 */
async function archivedEngagementCorrection(): Promise<{
  readonly store: Store;
  readonly base: string;
  readonly body: string;
}> {
  const { store, base } = await startApp({ seed: seedRetainerSite });
  const fresh = await send(base, { path: "/new/time-entry" });
  assert.equal(fresh.status, 200);
  const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
    await openRendered(page, base, fresh.body, 200);
    const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
    await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
    const scoped = await readEditor(page);
    assert.equal(scoped.selected.client, "client-1", "choosing an engagement selects its stored client");
    assert.equal(scoped.rate, "", "the manual rate box stays empty when an engagement is chosen");
    await form.locator('[data-placement-select="project"]').selectOption("");
    assert.equal(await form.locator('[data-placement-select="project"]').inputValue(), "");
    await form.locator('[data-field="minutes"]').fill("0");
    await form.locator('[data-field="kind"]').selectOption("prep");
    await form.locator('[data-field="type"]').selectOption("billable");
    await form.locator('[data-field="description"]').fill("Planning");
    return await serializeEditor(page, "confirm");
  });
  assert.equal(chosen.controls.clientId, "client-1");
  assert.equal(chosen.controls.engagementId, "engagement-1");
  assert.equal(chosen.controls.projectId, "", "Project stays at Engagement only");
  assert.equal(chosen.controls.rate, "", "the manual entry submits no own rate when the box is left empty");
  await store.setArchived("engagement", "engagement-1", true);
  const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
  assert.equal(refused.status, 400, "zero minutes is refused while the engagement is unavailable");
  assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
  return { store, base, body: refused.body };
}

/** One attempt's summary text, as read from the corrected editor's alert. */
function correctedAttempt(
  base: string,
  body: string,
  submitter: "confirm" | "draft",
): Promise<{
  readonly state: BrowserEditorState;
  readonly serialized: { readonly action: string; readonly controls: Record<string, string> };
}> {
  return withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
    await openRendered(browser, base, body);
    const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
    await form.locator('[data-field="minutes"]').fill("30");
    const serialized = await serializeEditor(browser, submitter);
    const state = await readEditor(browser);
    return { state, serialized };
  });
}


/** The pricing fixture D1 names: Northwind, Annual at 200 with quarter hour and Spring at 100 with none. */
async function seedPricingSite(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind" });
  await store.createEngagement({ clientId: "client-1", name: "Annual", hourlyRate: 200, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-1", name: "Spring", hourlyRate: 100, roundingRule: "none" });
}

/** D1: an empty or typed rate keeps its literal text through refusals and saves the right price. */
describe("manual rate separation", () => {
  it("D1: inherits or overrides the engagement price through both submit actions and both refusals", async () => {
    for (const run of [{ rate: "", charged: 50, saved: undefined }, { rate: "80", charged: 40, saved: 80 }] as const) {
      for (const submitter of ["confirm", "draft"] as const) {
        const { store, base } = await startApp({ seed: seedPricingSite });
        const ledger = () => store.snapshot().timeEntries ?? [];
        assert.equal(ledger().length, 0, "the ledger starts empty");
        const baseFields: Record<string, string> = {
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: "30",
          kind: "research",
          type: "billable",
          description: "Planning",
          action: submitter,
        };
        if (run.rate !== "") baseFields.rate = run.rate;
        const empty = await send(base, { method: "POST", path: "/new/time-entry", form: { ...baseFields, minutes: "0" } });
        assert.equal(empty.status, 400, "zero minutes is refused");
        const zeroPage = new Page(empty.body);
        const zeroScope = editorScope(zeroPage, "manual");
        assert.equal(namedControl(zeroPage, zeroScope, "minutes").reason, "minutes must be a whole number of at least 1.");
        assert.equal(namedControl(zeroPage, zeroScope, "rate").value, run.rate, "the submitted rate text is preserved");
        assert.equal(placementChoice(zeroPage, zeroScope, "engagement").value, "engagement-1", "the submitted placement is preserved");
        assert.equal(placementChoice(zeroPage, zeroScope, "project").value, "", "the project choice is preserved");
        assert.equal(namedControl(zeroPage, zeroScope, "description").value, "Planning", "the remaining fields are preserved");
        assert.equal(ledger().length, 0, "the refusal writes nothing");

        const spring = { ...baseFields, engagementId: "engagement-2", minutes: "30", date: "" };
        const noDate = await send(base, { method: "POST", path: "/new/time-entry", form: spring });
        assert.equal(noDate.status, 400, "a missing date is refused");
        const datePage = new Page(noDate.body);
        const dateScope = editorScope(datePage, "manual");
        assert.equal(namedControl(datePage, dateScope, "date").reason, "time entry.date must be a YYYY-MM-DD date");
        assert.equal(namedControl(datePage, dateScope, "rate").value, run.rate, "the rate text survives the date refusal");
        assert.equal(placementChoice(datePage, dateScope, "engagement").value, "engagement-2", "the Spring placement is kept");
        assert.equal(namedControl(datePage, dateScope, "minutes").value, "30", "the minutes are kept");
        assert.equal(ledger().length, 0, "the refusal writes nothing");

        const saved = await send(base, { method: "POST", path: "/new/time-entry", form: { ...spring, date: "2026-12-18" } });
        assert.equal(saved.status, 303, `${submitter} saves the restored date`);
        assert.equal(saved.headers.location, "/time");
        const entries = ledger();
        assert.equal(entries.length, 1, "exactly one entry is saved");
        const entry = entries[0]!;
        assert.equal(entry.engagementId, "engagement-2");
        assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
        assert.equal(entry.amount, run.charged, "the charge follows the inherited or overridden rate");
        assert.equal(entry.rate, run.charged === 50 ? 100 : 80, "the projected effective rate is the engagement price or the literal override");
        assert.equal("rateInherited" in (entry as unknown as Record<string, unknown>), run.rate === "", "only a blank submission is projected as inherited");
      }
    }
  });

  it("D1: a 30-minute Annual save through each action stores the inherited record and projects its price", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base, directory } = await startApp({ seed: seedPricingSite });
      const saved = await send(base, {
        method: "POST",
        path: "/new/time-entry",
        form: {
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: "30",
          kind: "research",
          type: "billable",
          description: "Planning",
          action: submitter,
        },
      });
      assert.equal(saved.status, 303, `${submitter} saves the entry`);
      assert.equal(saved.headers.location, "/time");
      const projected = (store.snapshot().timeEntries ?? [])[0]!;
      assert.equal(projected.rate, 200, "the projected effective rate is the engagement price");
      assert.equal(projected.rateInherited, true, "the projection marks the rate inherited");
      assert.equal(projected.amount, 100, "30 minutes at $200 with quarter-hour rounding is $100.00");
      assert.equal(projected.roundingRule, "quarter_hour");
      assert.equal(projected.state, submitter === "confirm" ? "confirmed" : "draft");
      const durable = JSON.parse(readFileSync(join(directory, "workspace.json"), "utf8")) as {
        timeEntries: Record<string, unknown>[];
      };
      const record = durable.timeEntries[0]!;
      assert.equal("rate" in record, false, "the durable record carries no own rate");
      assert.equal(record.inheritedRate, 200, "the durable record stores the inherited price");
    }
  });

  it("D1: an explicit equal price, zero and an unpriced engagement behave apart", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seedPricingSite(seeded);
        await seeded.createEngagement({ clientId: "client-1", name: "Learning", roundingRule: "quarter_hour" });
      },
    });
    const form = (fields: Record<string, string>) => ({
      clientId: "client-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "research",
      type: "billable",
      description: "Planning",
      action: "confirm",
      ...fields,
    });
    const equal = await send(base, { method: "POST", path: "/new/time-entry", form: form({ engagementId: "engagement-1", rate: "200" }) });
    assert.equal(equal.status, 303);
    const entries = () => store.snapshot().timeEntries ?? [];
    const first = entries()[0]!;
    assert.equal(first.rate, 200);
    assert.equal("rateInherited" in (first as unknown as Record<string, unknown>), false, "an explicit equal price is not inherited");
    const zero = await send(base, { method: "POST", path: "/new/time-entry", form: form({ engagementId: "engagement-1", rate: "0" }) });
    assert.equal(zero.status, 303);
    assert.equal(entries()[1]!.rate, 0, "a zero override charges nothing");
    assert.equal(entries()[1]!.amount, 0);
    const unpriced = await send(base, { method: "POST", path: "/new/time-entry", form: form({ engagementId: "engagement-3" }) });
    assert.equal(unpriced.status, 303);
    assert.equal(entries()[2]!.rate, null, "an unpriced engagement projects no rate");
    assert.equal(entries()[2]!.amount, null, "an unpriced entry charges no amount");
  });

  it("D2: a live placement change with an empty box inherits Spring, and a typed rate stays typed", async () => {
    const { base } = await startApp({ seed: seedPricingSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-field="minutes"]').fill("30");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the box stays empty");
      assert.ok((await form.locator("[data-rate-source]").innerText()).includes("Inherits $200.00 from Annual"));
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "changing engagement leaves the box empty");
      assert.ok((await form.locator("[data-rate-source]").innerText()).includes("Inherits $100.00 from Spring"), "the source names the new engagement");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$50.00", "the preview follows the new inherited price");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "80", "the typed rate stays in the box");
      assert.ok((await form.locator("[data-rate-source]").innerText()).includes("If blank, this entry inherits $200.00 from Annual"), "the guidance identifies Annual's reference price");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$40.00", "the override prices the entry across the change");
      await form.locator("[data-placement-select=\"engagement\"]").selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "80", "the typed rate is still kept");
      assert.ok((await form.locator("[data-rate-source]").innerText()).includes("If blank, this entry inherits $100.00 from Spring"), "the guidance identifies Spring's reference price");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$40.00", "the override still prices the entry");
      assert.equal(await browser.locator("[data-preview-multiplier]").first().innerText(), "0.50 h × $80");
    });
  });
});

describe("manual time-entry corrections", () => {
  it("keeps a submitted placement and refuses an unchanged empty correction until a client is chosen (D1)", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const ledger = () => JSON.stringify(store.snapshot().timeEntries ?? []);
    assert.equal(ledger(), "[]", "the example ledger starts empty");

    const complete = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "0",
        kind: "prep",
        type: "billable",
        description: "Planning",
        rate: "80",
        action: "confirm",
      },
    });
    assert.equal(complete.status, 400, "zero minutes is refused");
    const completePage = new Page(complete.body);
    const completeScope = editorScope(completePage, "manual");
    assert.equal(attrOf(completeScope, "action"), "/new/time-entry");
    assert.equal(placementChoice(completePage, completeScope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(completePage, completeScope, "engagement").label, "Spring Planning Review");
    assert.equal(placementChoice(completePage, completeScope, "project").label, "Website Refresh");
    assert.equal(namedControl(completePage, completeScope, "rate").value, "80", "the submitted rate is retained");
    assert.equal(ledger(), "[]", "the refusal writes nothing");

    const cleared = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, complete.body);
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(page);
      await form.locator('[data-placement-select="client"]').selectOption("");
      await form.locator('[data-field="minutes"]').fill("30");
      const serialized = await serializeEditor(page, "confirm");
      return { initial, serialized };
    });
    assert.deepEqual(cleared.initial.selected, {
      client: "client-1",
      engagement: "engagement-1",
      project: "project-1",
    });
    assert.equal(cleared.initial.rate, "80", "the rate override survives initialization");
    assert.equal(cleared.initial.pendingEngagementId, "", "an ordinary correction carries no correction context");
    assert.equal("pendingEngagementId" in cleared.serialized.controls, false);
    assert.equal(cleared.serialized.action, "/new/time-entry");
    assert.equal(cleared.serialized.controls.clientId, "");
    assert.equal(cleared.serialized.controls.engagementId, "");
    assert.equal(cleared.serialized.controls.projectId, "");
    assert.equal(cleared.serialized.controls.minutes, "30");

    const empty = await send(base, {
      method: "POST",
      path: cleared.serialized.action,
      form: cleared.serialized.controls,
    });
    assert.equal(empty.status, 400, "an empty placement is refused");
    assert.match(alertText(new Page(empty.body)), /Choose a client, engagement or project\./);
    assert.equal(ledger(), "[]", "the refused empty placement writes nothing");

    const retried = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, empty.body);
      const initial = await readEditor(page);
      const unchanged = await serializeEditor(page, "confirm");
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="client"]').selectOption("client-1");
      const chosen = await readEditor(page);
      const selected = await serializeEditor(page, "confirm");
      return { initial, unchanged, chosen, selected };
    });
    assert.deepEqual(retried.initial.selected, { client: "", engagement: "", project: "" });
    assert.deepEqual(retried.unchanged.controls.clientId, "");
    assert.deepEqual(retried.unchanged.controls.engagementId, "");
    assert.deepEqual(retried.unchanged.controls.projectId, "");

    const again = await send(base, {
      method: "POST",
      path: retried.unchanged.action,
      form: retried.unchanged.controls,
    });
    assert.equal(again.status, 400, "an unchanged empty retry is refused again");
    assert.match(alertText(new Page(again.body)), /Choose a client, engagement or project\./);
    assert.equal(ledger(), "[]", "the refused retry writes nothing");

    assert.equal(retried.chosen.labels.client, "Northwind Advisory");
    assert.equal(retried.chosen.selected.engagement, "engagement-1", "the sole engagement is inferred");
    assert.equal(retried.chosen.selected.project, "", "no project is invented");
    assert.equal(retried.selected.action, "/new/time-entry");
    const saved = await send(base, {
      method: "POST",
      path: retried.selected.action,
      form: retried.selected.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "exactly one entry is committed");
    const entry = entries[0]!;
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.clientId, "client-1");
    assert.equal(entry.engagementId, "engagement-1");
    assert.equal(entry.projectId, undefined, "no project was chosen");
    assert.equal(entry.minutes, 30);
    assert.equal(entry.kind, "prep");
    assert.equal(entry.type, "billable");
    assert.equal(entry.description, "Planning");
  });

  it("keeps omitted placement selectors empty through initialization and refuses a Save draft retry", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        rate: "80",
        action: "draft",
      },
    });
    assert.equal(refused.status, 400, "a draft still needs a placement");
    const refusedPage = new Page(refused.body);
    const scope = editorScope(refusedPage, "manual");
    assert.equal(placementChoice(refusedPage, scope, "client").value, "");
    assert.equal(placementChoice(refusedPage, scope, "engagement").value, "");
    assert.equal(placementChoice(refusedPage, scope, "project").value, "");
    assert.match(alertText(refusedPage), /Choose a client, engagement or project\./);
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");

    const draft = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, refused.body);
      const initial = await readEditor(page);
      const serialized = await serializeEditor(page, "draft");
      const unchanged = await serializeEditor(page, "draft");
      return { initial, serialized, unchanged };
    });
    assert.deepEqual(draft.initial.selected, { client: "", engagement: "", project: "" });
    assert.equal(draft.serialized.controls.action, "draft");
    assert.equal(draft.serialized.controls.clientId, "");
    assert.equal(draft.serialized.controls.engagementId, "");
    assert.equal(draft.serialized.controls.projectId, "");
    const retried = await send(base, {
      method: "POST",
      path: draft.unchanged.action,
      form: draft.unchanged.controls,
    });
    assert.equal(retried.status, 400, "an unchanged draft retry is refused");
    assert.match(alertText(new Page(retried.body)), /Choose a client, engagement or project\./);
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");
  });

  /** One refused archived-project correction produced through the real POST. */
  async function archivedCorrection(): Promise<{ readonly store: Store; readonly base: string; readonly body: string }> {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, fresh.body, 200);
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="project"]').selectOption("project-1");
      await form.locator('[data-field="minutes"]').fill("0");
      await form.locator('[data-field="kind"]').selectOption("prep");
      await form.locator('[data-field="type"]').selectOption("billable");
      await form.locator('[data-field="description"]').fill("Planning");
      await form.locator('[data-rate-input]').fill("80");
      return await serializeEditor(page, "confirm");
    });
    assert.equal(chosen.controls.projectId, "project-1");
    assert.equal(chosen.controls.clientId, "client-1");
    assert.equal(chosen.controls.engagementId, "engagement-1");
    await store.setArchived("project", "project-1", true);
    const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
    assert.equal(refused.status, 400, "zero minutes is refused while the project is unavailable");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
    return { store, base, body: refused.body };
  }

  it("keeps an unavailable submitted project selected through a refused retry (D2)", async () => {
    const { store, base, body } = await archivedCorrection();
    const page = new Page(body);
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry");
    const minutes = page.descendants(scope).find((element) => attrOf(element, "data-field") === "minutes");
    assert.ok(minutes !== undefined, "the editor shows the Minutes control");
    const minutesAssociation = fieldAssociation(page, scope, "minutes");
    assert.equal(minutesAssociation.invalid, true, "Minutes is marked invalid");
    const project = namedControl(page, scope, "projectId");
    assert.equal(project.invalid, true, "Project is marked invalid");
    assert.equal(
      project.reason,
      "Website Refresh is unavailable. Choose another project or select Engagement only.",
      "the reason and remedy are associated with Project",
    );
    assert.equal(placementChoice(page, scope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review");
    assert.equal(placementChoice(page, scope, "project").value, "project-1");
    assert.equal(placementChoice(page, scope, "project").label, "Website Refresh (unavailable)");
    assert.deepEqual(
      placementOptionsOf(page, scope, "project").map((option) => [option.value, option.label, option.selectable]),
      [
        ["", "Engagement only", true],
        ["project-1", "Website Refresh (unavailable)", true],
        ["project-2", "Review", true],
      ],
    );
    assert.match(alertText(page), /minutes must be a whole number/, "the Minutes error is still shown");
    const summary = alertText(page);
    assert.equal(
      occurrences(summary, "minutes must be a whole number of at least 1."),
      1,
      "the summary above the controls states the complete Minutes message once",
    );
    assert.equal(
      occurrences(summary, UNAVAILABLE_PROJECT_REASON),
      1,
      "the summary above the controls states the unavailable-project explanation once",
    );
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const retried = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      const serialized = await serializeEditor(browser, "confirm");
      const drafted = await serializeEditor(browser, "draft");
      const state = await readEditor(browser);
      return { serialized, drafted, state };
    });
    assert.equal(retried.serialized.controls.projectId, "project-1", "the unavailable project survives serialization");
    assert.equal(retried.serialized.controls.minutes, "30");
    assert.equal(retried.drafted.controls.action, "draft", "Save draft submits the retained project too");
    assert.equal(retried.drafted.controls.projectId, "project-1", "the unavailable project survives a draft retry");
    assert.equal(retried.drafted.controls.minutes, "30");
    assert.deepEqual(retried.state.selected, {
      client: "client-1",
      engagement: "engagement-1",
      project: "project-1",
    });
    for (const attempt of [retried.serialized, retried.drafted]) {
      const again = await send(base, {
        method: "POST",
        path: attempt.action,
        form: attempt.controls,
      });
      assert.equal(again.status, 400, "the unavailable project is refused again through either submitter");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refused retry writes nothing");
      const againPage = new Page(again.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "project").value, "project-1");
      assert.equal(
        namedControl(againPage, againScope, "projectId").reason,
        "Website Refresh is unavailable. Choose another project or select Engagement only.",
        "the unavailable choice stays identified",
      );
      assert.equal(
        occurrences(alertText(againPage), UNAVAILABLE_PROJECT_REASON),
        1,
        "the summary repeats the unavailable-project explanation once",
      );
    }
  });

  it("resolves the unavailable project by choosing Review (D2)", async () => {
    const { store, base, body } = await archivedCorrection();
    const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator('[data-placement-select="project"]').selectOption("project-2");
      const state = await readEditor(browser);
      const serialized = await serializeEditor(browser, "confirm");
      return { state, serialized };
    });
    assert.equal(chosen.serialized.controls.projectId, "project-2", "the replacement project is submitted");
    assert.equal(
      chosen.state.projects.some((option) => option.value === "project-1"),
      false,
      "the rejected project is no longer offered",
    );
    assert.equal(chosen.state.projectReason, "", "the obsolete explanation is removed");
    assert.equal(chosen.state.fieldErrors.includes("Website Refresh is unavailable. Choose another project or select Engagement only."), false);
    const saved = await send(base, {
      method: "POST",
      path: chosen.serialized.action,
      form: chosen.serialized.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "exactly one entry is committed");
    assert.equal(entries[0]!.state, "confirmed");
    assert.equal(entries[0]!.clientId, "client-1");
    assert.equal(entries[0]!.engagementId, "engagement-1");
    assert.equal(entries[0]!.projectId, "project-2");
    assert.equal(entries[0]!.minutes, 30);
    assert.equal(entries[0]!.kind, "prep");
    assert.equal(entries[0]!.type, "billable");
    assert.equal(entries[0]!.description, "Planning");
  });

  it("resolves the unavailable project by choosing Engagement only (D2)", async () => {
    const { store, base, body } = await archivedCorrection();
    const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator('[data-placement-select="project"]').selectOption("");
      const state = await readEditor(browser);
      const serialized = await serializeEditor(browser, "confirm");
      return { state, serialized };
    });
    assert.equal(chosen.serialized.controls.projectId, "", "Engagement only submits the empty project value");
    assert.equal(chosen.serialized.controls.engagementId, "engagement-1");
    assert.equal(chosen.state.selected.project, "");
    assert.equal(chosen.state.projectReason, "", "the obsolete explanation is removed");
    const saved = await send(base, {
      method: "POST",
      path: chosen.serialized.action,
      form: chosen.serialized.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "exactly one entry is committed");
    assert.equal(entries[0]!.state, "confirmed");
    assert.equal(entries[0]!.clientId, "client-1");
    assert.equal(entries[0]!.engagementId, "engagement-1");
    assert.equal(entries[0]!.projectId, undefined, "no project was chosen");
    assert.equal(entries[0]!.minutes, 30);
  });

  it("escapes a stored project name and an unknown submitted project id in the correction HTML", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "Northwind Advisory" });
        await seeded.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createProject({ engagementId: "engagement-1", name: `<b>Site & Co</b> "x"` });
        await seeded.createProject({ engagementId: "engagement-1", name: "Review" });
      },
    });
    await store.setArchived("project", "project-1", true);
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "the archived project is refused");
    assert.equal(refused.body.includes("<b>Site"), false, "no raw markup from the stored project name is emitted");
    assert.match(refused.body, /data-unavailable="true"/, "the archived project is retained as an unavailable choice");
    assert.ok(
      refused.body.includes("&lt;b&gt;Site &amp; Co&lt;/b&gt; &quot;x&quot; (unavailable)"),
      "the stored name is escaped once as text",
    );
    assert.match(refused.body, /&lt;b&gt;Site &amp; Co&lt;\/b&gt; &quot;x&quot; is unavailable\./, "the reason names the escaped stored project");

    const unknown = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: `"><img src=x onerror=alert(1)>`,
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(unknown.status, 400, "an unknown project is refused");
    assert.equal(unknown.body.includes("<img src=x"), false, "no raw image tag is emitted");
    assert.equal(unknown.body.includes("onerror=alert(1)>"), false, "the submitted markup is escaped");
    assert.match(unknown.body, /data-unavailable="true"/);
    assert.ok(
      unknown.body.includes("&lt;img src=x onerror=alert(1)&gt; (unavailable)"),
      "the submitted id is the escaped fallback label",
    );
    assert.equal(
      unknown.body.includes('type="hidden" name="pendingEngagementId"'),
      false,
      "an available engagement carries no correction context",
    );
  });

  it("retains an archived engagement through a minutes-only retry with either submitter (D1)", async () => {
    const { store, base, body } = await archivedEngagementCorrection();
    const page = new Page(body);
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry");
    assert.deepEqual(
      placementOptionsOf(page, scope, "engagement").map((option) => [option.value, option.label, option.selectable]),
      [
        ["", "Client only", true],
        ["engagement-1", "Spring Planning Review (unavailable)", true],
        ["engagement-2", "Annual Advisory Retainer", true],
      ],
      "the archived engagement is retained enabled beside the selectable replacement",
    );
    const choice = placementChoice(page, scope, "engagement");
    assert.equal(choice.value, "engagement-1");
    assert.equal(choice.label, "Spring Planning Review (unavailable)");
    assert.equal(placementChoice(page, scope, "client").label, "Northwind Advisory", "the valid submitted client stays selected");
    assert.equal(placementChoice(page, scope, "project").value, "", "Project stays at Engagement only");
    const engagement = namedControl(page, scope, "engagementId");
    assert.equal(engagement.invalid, true, "Engagement is marked invalid");
    assert.equal(engagement.reason, UNAVAILABLE_ENGAGEMENT_REASON, "the reason and remedy are associated with Engagement");
    const summary = alertText(page);
    assert.equal(occurrences(summary, "minutes must be a whole number of at least 1."), 1, "the Minutes message stays in the summary once");
    assert.equal(occurrences(summary, UNAVAILABLE_ENGAGEMENT_REASON), 1, "the summary states the unavailable-engagement explanation once");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const initialized = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      return await readEditor(browser);
    });
    assert.deepEqual(initialized.selected, {
      client: "client-1",
      engagement: "engagement-1",
      project: "",
    }, "initialization keeps the submitted engagement instead of inferring another");
    assert.equal(initialized.labels.engagement, "Spring Planning Review (unavailable)");
    assert.equal(initialized.engagementReason, UNAVAILABLE_ENGAGEMENT_REASON);
    assert.equal(initialized.pendingEngagementId, "engagement-1", "the correction context names the retained engagement");
    assert.equal(initialized.rate, "", "the submitted empty rate stays empty while the engagement is unresolved");
    assert.equal(
      initialized.engagements.some((option) => option.value === "engagement-2" && option.selectable),
      true,
      "Annual Advisory Retainer stays selectable",
    );

    for (const submitter of ["confirm", "draft"] as const) {
      const attempt = await correctedAttempt(base, body, submitter);
      assert.equal(attempt.serialized.action, "/new/time-entry");
      assert.equal(attempt.serialized.controls.action, submitter);
      assert.equal(attempt.serialized.controls.engagementId, "engagement-1", `${submitter} retains the unavailable engagement id`);
      assert.equal(attempt.serialized.controls.minutes, "30");
      assert.equal(attempt.serialized.controls.rate, "", `${submitter} keeps the empty rate control empty`);
      assert.equal(attempt.serialized.controls.pendingEngagementId, "engagement-1", `${submitter} carries the correction context`);
      assert.deepEqual(attempt.state.selected, { client: "client-1", engagement: "engagement-1", project: "" });
      const again = await send(base, { method: "POST", path: attempt.serialized.action, form: attempt.serialized.controls });
      assert.equal(again.status, 400, `${submitter} refuses the minutes-only correction`);
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, `${submitter} writes nothing`);
      const againPage = new Page(again.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "engagement").value, "engagement-1", `${submitter} keeps engagement-1`);
      assert.equal(
        namedControl(againPage, againScope, "engagementId").reason,
        UNAVAILABLE_ENGAGEMENT_REASON,
        `${submitter} repeats the explanation`,
      );
      assert.equal(occurrences(alertText(againPage), UNAVAILABLE_ENGAGEMENT_REASON), 1);
    }
  });

  it("resolves the archived engagement only on an explicit replacement and stores its rate (D2)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base, body } = await archivedEngagementCorrection();
      const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
        await openRendered(browser, base, body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        return {
          state: await readEditor(browser),
          serialized: await serializeEditor(browser, submitter),
        };
      });
      assert.equal(chosen.serialized.controls.engagementId, "engagement-2", "the replacement engagement is submitted");
      assert.equal(chosen.state.selected.engagement, "engagement-2", "the replacement is selected in the browser");
      assert.equal(
        chosen.state.engagements.some((option) => option.value === "engagement-1"),
        false,
        "the unavailable engagement choice is removed",
      );
      assert.equal(chosen.state.engagementReason, "", "the obsolete explanation is removed");
      assert.equal(chosen.state.fieldErrors.includes(UNAVAILABLE_ENGAGEMENT_REASON), false);
      assert.equal(chosen.state.pendingEngagementId, "", "the correction context is removed on the explicit replacement");
      assert.equal(
        "pendingEngagementId" in chosen.serialized.controls,
        false,
        "an explicit replacement no longer submits the correction context",
      );
      assert.equal(chosen.state.rate, "", "the replacement's price is shown as the source, not copied into the box");
      assert.equal(chosen.state.rule, "Nearest half hour", "the replacement's rounding rule drives the preview");
      const saved = await send(base, { method: "POST", path: chosen.serialized.action, form: chosen.serialized.controls });
      assert.equal(saved.status, 303, `${submitter} saves the deliberate replacement`);
      assert.equal(saved.headers.location, "/time");
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1, `${submitter} stores exactly one entry`);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft", `${submitter} keeps the chosen state`);
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, undefined, "the project stays unset");
      assert.equal(entry.date, "2026-12-18");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.kind, "prep");
      assert.equal(entry.type, "billable");
      assert.equal(entry.description, "Planning");
      assert.equal(entry.rate, 200);
      assert.equal(entry.roundingRule, "half_hour");
    }
  });

  it("compares a later explicit edit with the replacement engagement's copied rate (scripted)", async () => {
    const { store, base, body } = await archivedEngagementCorrection();
    const probe = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      const copied = await serializeEditor(browser, "confirm");
      const copiedState = await readEditor(browser);
      await form.locator('[data-rate-input]').fill("100");
      const edited = await serializeEditor(browser, "confirm");
      return { copied, copiedState, edited };
    });
    assert.equal(probe.copied.controls.engagementId, "engagement-2");
    assert.equal(probe.copiedState.rate, "", "the empty box stays empty after the replacement");
    assert.equal("correctionInheritedRate" in probe.copied.controls, false, "no copied-rate marker is submitted");
    assert.equal(probe.edited.controls.rate, "100", "the explicit edit is submitted");
    const saved = await send(base, { method: "POST", path: probe.edited.action, form: probe.edited.controls });
    assert.equal(saved.status, 303, "the explicit override is saved");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.engagementId, "engagement-2");
    assert.equal(entries[0]!.rate, 100, "the explicit edit to a previously displayed price is kept as a literal override");
  });

  it("keeps the archived engagement pending through an empty Client only selection and a rate override", async () => {
    const { store, base, body } = await archivedEngagementCorrection();
    const probed = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("");
      const emptied = await readEditor(browser);
      await form.locator('[data-field="minutes"]').fill("30");
      const serialized = await serializeEditor(browser, "confirm");
      await form.locator('[data-rate-input]').fill("75");
      const overridden = await readEditor(browser);
      await form.locator('[data-rate-input]').dispatchEvent("input");
      const preview = await browser.locator("[data-preview-amount]").first().innerText();
      return { emptied, serialized, overridden, preview };
    });
    assert.equal(probed.emptied.selected.engagement, "engagement-1", "an empty Client only choice keeps the retained engagement");
    assert.equal(probed.emptied.pendingEngagementId, "engagement-1", "an empty choice keeps the correction context");
    assert.equal(probed.serialized.controls.pendingEngagementId, "engagement-1", "the hidden context survives an empty selection");
    assert.equal(probed.serialized.controls.engagementId, "engagement-1", "the retained id survives an empty engagement selection");
    assert.equal(
      probed.emptied.engagements.some((option) => option.label === "Spring Planning Review (unavailable)"),
      true,
      "the retained choice is still offered",
    );
    assert.equal(probed.overridden.rate, "75", "the rate may still be overridden while the engagement is pending");
    assert.equal(probed.preview, "$37.50", "the override prices the preview without resolving the engagement");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "no probe writes an entry");
  });

  it("retains an archived engagement and project independently in one correction", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    const chosen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-placement-select="project"]').selectOption("project-1");
      await form.locator('[data-field="minutes"]').fill("0");
      await form.locator('[data-field="kind"]').selectOption("prep");
      await form.locator('[data-field="type"]').selectOption("billable");
      await form.locator('[data-field="description"]').fill("Planning");
      return await serializeEditor(browser, "confirm");
    });
    await store.setArchived("engagement", "engagement-1", true);
    await store.setArchived("project", "project-1", true);
    const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
    assert.equal(refused.status, 400);
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review (unavailable)");
    assert.equal(placementChoice(page, scope, "project").label, "Website Refresh (unavailable)");
    assert.equal(namedControl(page, scope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
    assert.equal(
      namedControl(page, scope, "projectId").reason,
      "Website Refresh is unavailable. Choose another project or select Engagement only.",
    );
    const summary = alertText(page);
    assert.equal(occurrences(summary, UNAVAILABLE_ENGAGEMENT_REASON), 1);
    assert.equal(occurrences(summary, "Website Refresh is unavailable. Choose another project or select Engagement only."), 1);

    const replaced = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      const pending = await readEditor(browser);
      const kept = await serializeEditor(browser, "confirm");
      await form.locator('[data-placement-select="project"]').selectOption("");
      const state = await readEditor(browser);
      const serialized = await serializeEditor(browser, "confirm");
      return { pending, kept, state, serialized };
    });
    assert.equal(replaced.pending.selected.engagement, "engagement-2");
    assert.equal(replaced.pending.engagementReason, "", "the engagement explanation is cleared on replacement");
    assert.equal(replaced.pending.rate, "");
    assert.equal(
      replaced.kept.controls.projectId,
      "project-1",
      "an independently unavailable project stays retained after the engagement replacement",
    );
    assert.equal(
      replaced.pending.projects.some((option) => option.value === "project-1" && option.selectable),
      true,
      "the retained project stays offered until it is explicitly resolved",
    );
    const stillRefused = await send(base, { method: "POST", path: replaced.kept.action, form: replaced.kept.controls });
    assert.equal(stillRefused.status, 400, "the retained project is refused on its own");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);
    assert.equal(replaced.serialized.controls.projectId, "", "Engagement only removes the retained project");
    assert.equal(
      replaced.state.projects.some((option) => option.value === "project-1"),
      false,
      "the unavailable project choice is removed once Engagement only is chosen",
    );
    const saved = await send(base, { method: "POST", path: replaced.serialized.action, form: replaced.serialized.controls });
    assert.equal(saved.status, 303);
    const entry = (store.snapshot().timeEntries ?? [])[0]!;
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.projectId, undefined);
    assert.equal(entry.rate, 200, "an empty box inherits the replacement engagement's price");
  });

  it("escapes a stored engagement name and an unknown submitted engagement id in the correction HTML", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "Northwind Advisory" });
        await seeded.createEngagement({ clientId: "client-1", name: `<b>Retainer & Co</b> "x"`, hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 200, roundingRule: "half_hour" });
      },
    });
    await store.setArchived("engagement", "engagement-1", true);
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "the archived engagement is refused");
    assert.equal(refused.body.includes("<b>Retainer"), false, "no raw markup from the stored engagement name is emitted");
    assert.match(refused.body, /data-unavailable="true"/, "the archived engagement is retained as an unavailable choice");
    assert.ok(
      refused.body.includes("&lt;b&gt;Retainer &amp; Co&lt;/b&gt; &quot;x&quot; (unavailable)"),
      "the stored engagement name is escaped once as text",
    );
    assert.match(refused.body, /&lt;b&gt;Retainer &amp; Co&lt;\/b&gt; &quot;x&quot; is unavailable\./, "the reason names the escaped stored engagement");

    const unknown = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: `"><img src=x onerror=alert(1)>`,
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(unknown.status, 400, "an unknown engagement is refused");
    assert.equal(unknown.body.includes("<img src=x"), false, "no raw image tag is emitted");
    assert.equal(unknown.body.includes("onerror=alert(1)>"), false, "the submitted markup is escaped");
    assert.match(unknown.body, /data-unavailable="true"/);
    assert.ok(
      unknown.body.includes("&lt;img src=x onerror=alert(1)&gt; (unavailable)"),
      "the submitted id is the escaped fallback label",
    );
    assert.ok(
      unknown.body.includes('<input type="hidden" name="pendingEngagementId" value="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">'),
      "the correction context is escaped once as an attribute value",
    );
    assert.equal(
      refused.body.includes('<input type="hidden" name="pendingEngagementId" value="engagement-1">'),
      true,
      "the stored engagement id is the correction context",
    );
  });
  it("keeps an engagement-only second-client correction through initialization and stores it (D1)", async () => {
    const { store, base } = await startApp({ seed: seedSecondClientSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    assert.equal(ledger().length, 0, "the second-client ledger starts empty");

    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: secondClientCorrection({ engagementId: "engagement-3" }),
    });
    assert.equal(refused.status, 400, "zero minutes is refused");
    assert.match(alertText(new Page(refused.body)), /minutes must be a whole number of at least 1\./);
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "client").value, "client-2");
    assert.equal(placementChoice(page, scope, "client").label, "South");
    assert.equal(placementChoice(page, scope, "engagement").value, "engagement-3");
    assert.equal(placementChoice(page, scope, "engagement").label, "Support");
    assert.equal(placementChoice(page, scope, "project").value, "");
    assert.equal(placementChoice(page, scope, "project").label, "Engagement only");

    const corrected = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(browser);
      await form.locator('[data-field="minutes"]').fill("40");
      const serialized = await serializeEditor(browser, "confirm");
      const state = await readEditor(browser);
      return { initial, serialized, state };
    });
    assert.deepEqual(corrected.initial.selected, {
      client: "client-2",
      engagement: "engagement-3",
      project: "",
    }, "the supplied engagement resolves its stored client and leaves the omitted project empty");
    assert.equal(corrected.initial.labels.client, "South");
    assert.equal(corrected.initial.labels.engagement, "Support");
    assert.equal(corrected.initial.labels.project, "Engagement only");
    assert.deepEqual(corrected.state.selected, corrected.initial.selected, "initialization keeps the supplied placement");
    assert.equal(corrected.serialized.action, "/new/time-entry");
    assert.equal(corrected.serialized.controls.action, "confirm");
    assert.equal(corrected.serialized.controls.clientId, "client-2");
    assert.equal(corrected.serialized.controls.engagementId, "engagement-3");
    assert.equal(corrected.serialized.controls.projectId, "");
    assert.equal(corrected.serialized.controls.minutes, "40");

    const saved = await send(base, {
      method: "POST",
      path: corrected.serialized.action,
      form: corrected.serialized.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = ledger();
    assert.equal(entries.length, 1, "exactly one entry is committed");
    const entry = entries[0]!;
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.clientId, "client-2");
    assert.equal(entry.engagementId, "engagement-3");
    assert.equal(entry.projectId, undefined, "no project was supplied or invented");
    assert.equal(entry.minutes, 40);
    assert.equal(entry.kind, "prep");
    assert.equal(entry.type, "billable");
    assert.equal(entry.description, "Planning");
  });

  it("keeps a project-only second-client correction through initialization and stores it (D2)", async () => {
    const { store, base } = await startApp({ seed: seedSecondClientSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    assert.equal(ledger().length, 0, "the second-client ledger starts empty");

    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: secondClientCorrection({ projectId: "project-1" }),
    });
    assert.equal(refused.status, 400, "zero minutes is refused");
    assert.match(alertText(new Page(refused.body)), /minutes must be a whole number of at least 1\./);
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "client").value, "client-2");
    assert.equal(placementChoice(page, scope, "client").label, "South");
    assert.equal(placementChoice(page, scope, "engagement").value, "engagement-3");
    assert.equal(placementChoice(page, scope, "engagement").label, "Support");
    assert.equal(placementChoice(page, scope, "project").value, "project-1");
    assert.equal(placementChoice(page, scope, "project").label, "Pilot");

    const corrected = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(browser);
      await form.locator('[data-field="minutes"]').fill("40");
      const serialized = await serializeEditor(browser, "confirm");
      const state = await readEditor(browser);
      return { initial, serialized, state };
    });
    assert.deepEqual(corrected.initial.selected, {
      client: "client-2",
      engagement: "engagement-3",
      project: "project-1",
    }, "the supplied project resolves its stored engagement and client");
    assert.equal(corrected.initial.labels.client, "South");
    assert.equal(corrected.initial.labels.engagement, "Support");
    assert.equal(corrected.initial.labels.project, "Pilot");
    assert.deepEqual(corrected.state.selected, corrected.initial.selected, "initialization keeps the supplied placement");
    assert.equal(corrected.serialized.action, "/new/time-entry");
    assert.equal(corrected.serialized.controls.action, "confirm");
    assert.equal(corrected.serialized.controls.clientId, "client-2");
    assert.equal(corrected.serialized.controls.engagementId, "engagement-3");
    assert.equal(corrected.serialized.controls.projectId, "project-1");
    assert.equal(corrected.serialized.controls.minutes, "40");

    const saved = await send(base, {
      method: "POST",
      path: corrected.serialized.action,
      form: corrected.serialized.controls,
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = ledger();
    assert.equal(entries.length, 1, "exactly one entry is committed");
    const entry = entries[0]!;
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.clientId, "client-2");
    assert.equal(entry.engagementId, "engagement-3");
    assert.equal(entry.projectId, "project-1");
    assert.equal(entry.minutes, 40);
    assert.equal(entry.kind, "prep");
    assert.equal(entry.type, "billable");
    assert.equal(entry.description, "Planning");
  });

  it("names the chosen engagement in the Entry amount source once an initially unresolved placement is priced (D3)", async () => {
    const { store, base } = await startApp({ seed: seedSecondClientSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: secondClientCorrection({ clientId: "client-2" }),
    });
    assert.equal(refused.status, 400, "zero minutes is refused");
    assert.match(alertText(new Page(refused.body)), /minutes must be a whole number of at least 1\./);
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "client").value, "client-2");
    assert.equal(placementChoice(page, scope, "client").label, "South");
    assert.equal(placementChoice(page, scope, "engagement").value, "");
    assert.equal(placementChoice(page, scope, "engagement").label, "Client only");
    assert.equal(placementChoice(page, scope, "project").value, "");
    assert.equal(placementChoice(page, scope, "project").label, "Engagement only");
    const prerequisite = page
      .descendants(scope)
      .find((element) => element.attrs.some((entry) => entry.name === "data-placement-prerequisite"));
    assert.ok(prerequisite !== undefined, "the editor shows its placement prerequisite");
    assert.equal(
      prerequisite!.attrs.some((entry) => entry.name === "hidden"),
      false,
      "the prerequisite is visible while two engagements exist",
    );
    assert.equal(visibleText(prerequisite!), "Choose an engagement for South.");
    assert.deepEqual(amountCardLinks(page, amountCardScope(page)), [], "no engagement link is offered while unresolved");

    const probed = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const card = browser.locator('aside[aria-label="Entry amount"]').first();
      const initial = await readEditor(browser);
      const initialAmount = await readAmountCard(browser);
      const initialLinks = await card.getByRole("link").count();
      const prerequisite = form.locator("[data-placement-prerequisite]").first();
      const prerequisiteVisible = await prerequisite.isVisible();
      const prerequisiteText = (await prerequisite.innerText()).trim();
      await form.locator('[data-field="minutes"]').fill("40");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-3");
      const chosen = await readEditor(browser);
      const amount = await readAmountCard(browser);
      const supportLinks = await card.getByRole("link", { name: "Support" }).count();
      return { initial, initialAmount, initialLinks, prerequisiteVisible, prerequisiteText, chosen, amount, supportLinks };
    });
    assert.deepEqual(probed.initial.selected, { client: "client-2", engagement: "", project: "" });
    assert.equal(probed.initial.labels.client, "South");
    assert.equal(probed.initial.labels.engagement, "Client only");
    assert.equal(probed.initial.labels.project, "Engagement only");
    assert.equal(probed.initialLinks, 0, "the Entry amount card carries no engagement link at all");
    assert.deepEqual(probed.initialAmount.links, [], "the Entry amount card carries no engagement anchor while unresolved");
    assert.ok(probed.initialAmount.source.includes("No engagement rate"), "an unresolved placement names no engagement rate");
    assert.equal(probed.initialAmount.sourceVisible, true, "the source text is visible to the person");
    assert.equal(probed.prerequisiteVisible, true, "initialization keeps the prerequisite visible");
    assert.equal(probed.prerequisiteText, "Choose an engagement for South.");
    assert.equal(probed.chosen.selected.engagement, "engagement-3");
    assert.equal(probed.amount.rate, "", "the chosen engagement never fills the manual rate box");
    assert.equal(probed.amount.rule, "Nearest half hour");
    assert.equal(probed.amount.minutes, "40 min");
    assert.equal(probed.amount.hours, "0.5 h");
    assert.equal(probed.amount.amount, "$100.00");
    assert.equal(probed.amount.state, "priced");
    assert.equal(probed.amount.multiplier, "0.5 h × $200");
    assert.deepEqual(probed.amount.links, [], "the manual card replaces the engagement link with plain source text");
    assert.equal(probed.supportLinks, 0, "no accessible link is named Support on the manual card");
    assert.ok(probed.amount.source.includes("Inherits $200.00 from Support"), "the source text shows the two-decimal price and engagement label");
    assert.equal(probed.amount.sourceVisible, true, "the source text is visible");
    assert.equal(ledger().length, 0, "no probe writes an entry");
  });
  it("refuses a scriptless Client only correction and saves an explicit replacement (D1)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base } = await startApp({ seed: seedReplacementSite });
      const ledger = () => store.snapshot().timeEntries ?? [];

      // Open the live form before archiving the selected records.
      const fresh = await send(base, { path: "/new/time-entry" });
      assert.equal(fresh.status, 200);
      const chosen = await withScriptlessPage(async (browser) => {
        await browser.setContent(fresh.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
        await form.locator('[data-field="minutes"]').fill("0");
        await form.locator('[data-field="kind"]').selectOption("prep");
        await form.locator('[data-field="type"]').selectOption("billable");
        await form.locator('[data-field="description"]').fill("Planning");
        return await serializeEditor(browser, "confirm");
      });
      assert.equal(chosen.action, "/new/time-entry");
      assert.equal(chosen.controls.clientId, "client-1");
      assert.equal(chosen.controls.engagementId, "engagement-1");
      assert.equal(chosen.controls.projectId, "", "Project stays at Engagement only");
      assert.equal(chosen.controls.rate, "", "an empty box submits no own rate");
      assert.equal("pendingEngagementId" in chosen.controls, false, "a fresh form carries no correction context");

      await store.setArchived("engagement", "engagement-1", true);
      const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(refused.status, 400, "zero minutes is refused while the engagement is unavailable");
      assert.equal(ledger().length, 0);
      const refusedPage = new Page(refused.body);
      const refusedScope = editorScope(refusedPage, "manual");
      assert.equal(placementChoice(refusedPage, refusedScope, "client").label, "Northwind Advisory");
      assert.equal(placementChoice(refusedPage, refusedScope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.equal(namedControl(refusedPage, refusedScope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
      assert.equal(occurrences(alertText(refusedPage), UNAVAILABLE_ENGAGEMENT_REASON), 1);
      assert.equal(namedControl(refusedPage, refusedScope, "rate").value, "", "the empty rate control stays empty");

      // A scriptless browser chooses Client only and enters 30 minutes.
      const emptyChoice = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(emptyChoice.controls.engagementId, "", "Client only submits the empty engagement value");
      assert.equal(emptyChoice.controls.pendingEngagementId, "engagement-1", "the correction context names the retained engagement");
      assert.equal(emptyChoice.controls.minutes, "30");
      assert.equal(emptyChoice.controls.rate, "", "the empty rate travels with the correction");

      const unresolved = await send(base, { method: "POST", path: emptyChoice.action, form: emptyChoice.controls });
      assert.equal(unresolved.status, 400, `${submitter} refuses an unresolved Client only correction`);
      assert.equal(ledger().length, 0, `${submitter} writes nothing for an unresolved replacement`);
      const unresolvedPage = new Page(unresolved.body);
      const unresolvedScope = editorScope(unresolvedPage, "manual");
      assert.equal(placementChoice(unresolvedPage, unresolvedScope, "client").label, "Northwind Advisory");
      assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").value, "engagement-1");
      assert.equal(namedControl(unresolvedPage, unresolvedScope, "rate").value, "", "the empty rate is preserved");
      assert.equal(namedControl(unresolvedPage, unresolvedScope, "minutes").value, "30", "the entered minutes are preserved");
      assert.equal(namedControl(unresolvedPage, unresolvedScope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
      assert.equal(occurrences(alertText(unresolvedPage), UNAVAILABLE_ENGAGEMENT_REASON), 1,
        "the summary states the unavailable-engagement explanation once");

      // The explicit replacement and a cleared rate save through the same form.
      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(unresolved.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        await form.locator('[data-rate-input]').fill("");
        const state = await readEditor(browser);
        const serialized = await serializeEditor(browser, submitter);
        return { state, serialized };
      });
      assert.equal(replaced.serialized.controls.engagementId, "engagement-2");
      assert.equal(replaced.serialized.controls.rate, "", "the rate is cleared for inheritance");
      assert.equal(replaced.serialized.controls.minutes, "30");
      assert.equal(replaced.serialized.controls.clientId, "client-1");
      assert.equal(replaced.serialized.controls.projectId, "");

      const saved = await send(base, { method: "POST", path: replaced.serialized.action, form: replaced.serialized.controls });
      assert.equal(saved.status, 303, `${submitter} saves the explicit replacement`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1, `${submitter} stores exactly one entry`);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, undefined, "the project stays unset");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.rate, 200, "a blank rate inherits the replacement engagement's rate");
      assert.equal(entry.roundingRule, "half_hour");
    }
  });

  it("offers the submitted client's replacement projects on the first refusal and saves them scriptlessly (D2)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base } = await startApp({ seed: seedReplacementSite });
      const ledger = () => store.snapshot().timeEntries ?? [];

      const fresh = await send(base, { path: "/new/time-entry" });
      assert.equal(fresh.status, 200);
      const chosen = await withScriptlessPage(async (browser) => {
        await browser.setContent(fresh.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
        await form.locator('[data-placement-select="project"]').selectOption("project-1");
        await form.locator('[data-field="minutes"]').fill("0");
        await form.locator('[data-field="kind"]').selectOption("prep");
        await form.locator('[data-field="type"]').selectOption("billable");
        await form.locator('[data-field="description"]').fill("Planning");
        return await serializeEditor(browser, "confirm");
      });
      assert.equal(chosen.controls.engagementId, "engagement-1");
      assert.equal(chosen.controls.projectId, "project-1");

      await store.setArchived("engagement", "engagement-1", true);
      await store.setArchived("project", "project-1", true);
      const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(refused.status, 400, "zero minutes is refused while both selections are unavailable");
      assert.equal(ledger().length, 0);

      const page = new Page(refused.body);
      const scope = editorScope(page, "manual");
      assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.equal(placementChoice(page, scope, "project").label, "Website Refresh (unavailable)");
      assert.deepEqual(
        placementOptionsOf(page, scope, "engagement").map((option) => [option.value, option.label, option.selectable]),
        [
          ["", "Client only", true],
          ["engagement-1", "Spring Planning Review (unavailable)", true],
          ["engagement-2", "Annual Advisory Retainer", true],
        ],
        "the replacement engagement is offered immediately",
      );
      assert.deepEqual(
        placementOptionsOf(page, scope, "project").map((option) => [option.value, option.label, option.selectable]),
        [
          ["", "Engagement only", true],
          ["project-1", "Website Refresh (unavailable)", true],
          ["project-3", "Retainer Review", true],
        ],
        "the submitted client's replacement projects are offered immediately",
      );
      assert.equal(namedControl(page, scope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
      assert.equal(
        namedControl(page, scope, "projectId").reason,
        "Website Refresh is unavailable. Choose another project or select Engagement only.",
      );
      assert.equal(occurrences(alertText(page), UNAVAILABLE_ENGAGEMENT_REASON), 1);
      assert.equal(
        occurrences(alertText(page), "Website Refresh is unavailable. Choose another project or select Engagement only."),
        1,
      );

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        await form.locator('[data-placement-select="project"]').selectOption("project-3");
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-rate-input]').fill("");
        const serialized = await serializeEditor(browser, submitter);
        return serialized;
      });
      assert.equal(replaced.controls.engagementId, "engagement-2");
      assert.equal(replaced.controls.projectId, "project-3");
      assert.equal(replaced.controls.rate, "");
      assert.equal(replaced.controls.minutes, "30");

      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the replacement pair`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, "project-3");
      assert.equal(entry.date, "2026-12-18");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.kind, "prep");
      assert.equal(entry.type, "billable");
      assert.equal(entry.description, "Planning");
      assert.equal(entry.rate, 200);
      assert.equal(entry.roundingRule, "half_hour");
    }
  });

  /** The incompatible visible pair Annual Advisory Retainer and Website Refresh, refused with zero minutes. */
  const INCOMPATIBLE_REASON =
    "Website Refresh belongs to Spring Planning Review, not Annual Advisory Retainer. Choose another project or select Engagement only.";

  async function incompatibleCorrection(
    submitter: "confirm" | "draft" = "confirm",
  ): Promise<{ readonly store: Store; readonly base: string; readonly body: string }> {
    const { store, base } = await startApp({ seed: seedReplacementSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    const chosen = await withScriptlessPage(async (browser) => {
      await browser.setContent(fresh.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-placement-select="project"]').selectOption("project-1");
      await form.locator('[data-field="date"]').fill("2026-12-18");
      await form.locator('[data-field="minutes"]').fill("0");
      await form.locator('[data-field="kind"]').selectOption("prep");
      await form.locator('[data-field="type"]').selectOption("billable");
      await form.locator('[data-field="description"]').fill("Planning");
      return await serializeEditor(browser, submitter);
    });
    assert.equal(chosen.controls.engagementId, "engagement-2");
    assert.equal(chosen.controls.projectId, "project-1");
    const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
    assert.equal(refused.status, 400, "zero minutes is refused even when both records are visible");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
    return { store, base, body: refused.body };
  }

  it("retains a visible project that belongs to another engagement and refuses a minutes-only retry (D1)", async () => {
    const { store, base, body } = await incompatibleCorrection();
    const page = new Page(body);
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry");
    assert.equal(placementChoice(page, scope, "engagement").value, "engagement-2");
    assert.equal(placementChoice(page, scope, "engagement").label, "Annual Advisory Retainer");
    assert.equal(placementChoice(page, scope, "project").value, "project-1");
    assert.equal(placementChoice(page, scope, "project").label, "Website Refresh");
    assert.deepEqual(
      placementOptionsOf(page, scope, "project").map((option) => [option.value, option.label, option.selectable]),
      [
        ["", "Engagement only", true],
        ["project-1", "Website Refresh", true],
        ["project-2", "Review", false],
        ["project-3", "Retainer Review", true],
      ],
      "the conflicting project stays selectable beside the compatible replacement",
    );
    const project = namedControl(page, scope, "projectId");
    assert.equal(project.invalid, true, "Project is marked invalid");
    assert.equal(project.reason, INCOMPATIBLE_REASON, "the explanation is associated with Project");
    const minutes = fieldAssociation(page, scope, "minutes");
    assert.equal(minutes.invalid, true, "Minutes is marked invalid");
    assert.equal(minutes.reason, "minutes must be a whole number of at least 1.");
    const summary = alertText(page);
    assert.equal(occurrences(summary, "minutes must be a whole number of at least 1."), 1);
    assert.equal(occurrences(summary, INCOMPATIBLE_REASON), 1);
    assert.equal(namedControl(page, scope, "rate").value, "", "the empty rate control is kept");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    for (const submitter of ["confirm", "draft"] as const) {
      const retried = await withScriptlessPage(async (browser) => {
        await browser.setContent(body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(retried.controls.engagementId, "engagement-2", `${submitter} keeps the submitted engagement`);
      assert.equal(retried.controls.projectId, "project-1", `${submitter} keeps the conflicting project`);
      assert.equal(retried.controls.minutes, "30");
      assert.equal(retried.controls.rate, "", "the empty rate control travels with the retry");
      assert.equal(retried.controls.action, submitter);
      const again = await send(base, { method: "POST", path: retried.action, form: retried.controls });
      assert.equal(again.status, 400, `${submitter} refuses the minutes-only correction`);
      const againPage = new Page(again.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "project").value, "project-1");
      assert.equal(namedControl(againPage, againScope, "projectId").reason, INCOMPATIBLE_REASON);
      assert.equal(occurrences(alertText(againPage), INCOMPATIBLE_REASON), 1);
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, `${submitter} writes nothing`);
    }
  });

  it("saves the deliberate correction of an incompatible project through either save action (D2)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      for (const resolution of ["project-3", ""] as const) {
        const { store, base, body } = await incompatibleCorrection(submitter);
        const chosen = await withScriptlessPage(async (browser) => {
          await browser.setContent(body);
          const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
          await form.locator('[data-field="minutes"]').fill("30");
          await form.locator('[data-placement-select="project"]').selectOption(resolution);
          return await serializeEditor(browser, submitter);
        });
        assert.equal(chosen.controls.engagementId, "engagement-2");
        assert.equal(chosen.controls.projectId, resolution, `${submitter} submits the chosen project`);
        assert.equal(chosen.controls.minutes, "30");
        assert.equal(chosen.controls.rate, "", "the empty box submits no own rate");
        const saved = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
        assert.equal(saved.status, 303, `${submitter} saves ${resolution === "" ? "Engagement only" : resolution}`);
        assert.equal(saved.headers.location, "/time");
        const entries = store.snapshot().timeEntries ?? [];
        assert.equal(entries.length, 1, "exactly one entry is committed");
        const entry = entries[0]!;
        assert.equal(entry.source, "manual");
        assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
        assert.equal(entry.clientId, "client-1");
        assert.equal(entry.engagementId, "engagement-2");
        assert.equal(entry.projectId, resolution === "" ? undefined : resolution);
        assert.equal(entry.date, "2026-12-18");
        assert.equal(entry.minutes, 30);
        assert.equal(entry.kind, "prep");
        assert.equal(entry.type, "billable");
        assert.equal(entry.description, "Planning");
        assert.equal(entry.rate, 200);
        assert.equal(entry.roundingRule, "half_hour");
      }
    }
  });

  it("keeps the conflicting project through the fixed script and clears it on a deliberate choice", async () => {
    const { store, base, body } = await incompatibleCorrection();
    const probed = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(browser);
      await form.locator('[data-field="minutes"]').fill("30");
      const edited = await readEditor(browser);
      const serialized = await serializeEditor(browser, "confirm");
      await form.locator('[data-placement-select="project"]').selectOption("project-3");
      const replaced = await readEditor(browser);
      const chosenSerialized = await serializeEditor(browser, "confirm");
      return { initial, edited, serialized, replaced, chosenSerialized };
    });
    assert.deepEqual(probed.initial.selected, {
      client: "client-1",
      engagement: "engagement-2",
      project: "project-1",
    }, "initialization keeps the incompatible pair as submitted");
    assert.equal(probed.initial.projectReason, INCOMPATIBLE_REASON);
    assert.equal(probed.initial.rate, "");
    assert.equal(probed.initial.rule, "Nearest half hour");
    assert.equal(
      probed.initial.projects.some((option) => option.value === "project-1" && option.selectable),
      true,
      "the conflicting project stays selectable",
    );
    assert.deepEqual(probed.edited.selected, probed.initial.selected, "a minutes edit keeps both selections");
    assert.equal(probed.serialized.controls.projectId, "project-1");
    assert.equal(probed.serialized.controls.engagementId, "engagement-2");
    assert.equal(probed.serialized.controls.minutes, "30");
    assert.equal(probed.replaced.selected.project, "project-3");
    assert.equal(probed.replaced.projectReason, "", "the obsolete explanation is removed");
    assert.equal(probed.replaced.fieldErrors.includes(INCOMPATIBLE_REASON), false);
    assert.equal(
      probed.replaced.projects.some((option) => option.value === "project-1" && option.selectable),
      false,
      "the rejected project is no longer offered as a choice",
    );
    assert.equal(probed.chosenSerialized.controls.projectId, "project-3");
    const saved = await send(base, { method: "POST", path: probed.chosenSerialized.action, form: probed.chosenSerialized.controls });
    assert.equal(saved.status, 303);
    const entry = (store.snapshot().timeEntries ?? [])[0]!;
    assert.equal(entry.clientId, "client-1");
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.projectId, "project-3");
  });

  it("escapes stored labels in the incompatible-project explanation", async () => {
    const { base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "Northwind Advisory" });
        await seeded.createEngagement({ clientId: "client-1", name: `<b>Spring</b> & Co`, hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createEngagement({ clientId: "client-1", name: "Retainer \"x\"", hourlyRate: 200, roundingRule: "half_hour" });
        await seeded.createProject({ engagementId: "engagement-1", name: `<i>Site</i> & Co` });
      },
    });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-2",
        projectId: "project-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "the mismatched visible pair is refused");
    assert.equal(refused.body.includes("<i>Site"), false, "no raw markup from the stored project name is emitted");
    assert.equal(refused.body.includes("<b>Spring"), false, "no raw markup from the stored engagement name is emitted");
    assert.ok(
      refused.body.includes("&lt;i&gt;Site&lt;/i&gt; &amp; Co belongs to &lt;b&gt;Spring&lt;/b&gt; &amp; Co"),
      "the explanation names the escaped stored labels once each",
    );
  });
  /** Submit Spring Planning Review with zero minutes and return the open correction body. */
  async function zeroMinutesCorrection(
    store: Store,
    base: string,
    scriptless: boolean,
    lead: "engagement-1",
  ): Promise<string> {
    void lead;
    const reply = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "",
        date: "2026-12-18",
        minutes: "0",
        kind: "prep",
        type: "billable",
        description: "Planning",
        rate: "",
        action: "confirm",
      },
    });
    assert.equal(reply.status, 400, "zero minutes opens the correction");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
    const source = reply.body;
    if (scriptless) {
      const controls = await withScriptlessPage(async (browser) => {
        await browser.setContent(source);
        return await serializeEditor(browser, "confirm");
      });
      return controls.controls.rate === "" ? source : source;
    }
    return source;
  }

  it("keeps the inherited rate through a correction whose engagement is archived while open (D1)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      for (const scriptless of [false, true]) {
        const { store, base } = await startApp({ seed: seedReplacementSite });
        const ledger = () => store.snapshot().timeEntries ?? [];
        const correctionBody = await zeroMinutesCorrection(store, base, scriptless, "engagement-1");
        const refusedPage = new Page(correctionBody);
        const refusedScope = editorScope(refusedPage, "manual");
        assert.equal(placementChoice(refusedPage, refusedScope, "engagement").value, "engagement-1");
        assert.equal(namedControl(refusedPage, refusedScope, "rate").value, "", "the empty rate control stays empty");

        // The engagement is archived while that correction is still open.
        await store.setArchived("engagement", "engagement-1", true);

        const emptied = await withScriptlessPage(async (browser) => {
          await browser.setContent(correctionBody);
          const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
          await form.locator('[data-placement-select="engagement"]').selectOption("");
          await form.locator('[data-field="minutes"]').fill("30");
          return await serializeEditor(browser, submitter);
        });
        assert.equal(emptied.controls.engagementId, "", "Client only submits the empty engagement value");
        assert.equal(emptied.controls.minutes, "30");
        assert.equal(emptied.controls.rate, "", "the empty rate control travels with the correction");

        const unresolved = await send(base, { method: "POST", path: emptied.action, form: emptied.controls });
        assert.equal(unresolved.status, 400, `${submitter} refuses the unresolved Client only correction`);
        assert.equal(ledger().length, 0, "the ledger remains empty");
        const unresolvedPage = new Page(unresolved.body);
        const unresolvedScope = editorScope(unresolvedPage, "manual");
        assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").label, "Spring Planning Review (unavailable)");
        assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").value, "engagement-1");
        assert.equal(namedControl(unresolvedPage, unresolvedScope, "minutes").value, "30", "the entered minutes are kept");
        assert.equal(namedControl(unresolvedPage, unresolvedScope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
        assert.equal(occurrences(alertText(unresolvedPage), UNAVAILABLE_ENGAGEMENT_REASON), 1);

        // Choosing Annual Advisory Retainer without editing the rate inherits its price.
        const replaced = await withScriptlessPage(async (browser) => {
          await browser.setContent(unresolved.body);
          const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
          await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
          return await serializeEditor(browser, submitter);
        });
        assert.equal(replaced.controls.engagementId, "engagement-2");
        assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched in the editor");
        assert.equal(replaced.controls.minutes, "30");

        const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
        assert.equal(saved.status, 303, `${submitter} saves the deliberate replacement`);
        assert.equal(saved.headers.location, "/time");
        const entries = ledger();
        assert.equal(entries.length, 1, "exactly one entry is stored");
        const entry = entries[0]!;
        assert.equal(entry.source, "manual");
        assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
        assert.equal(entry.clientId, "client-1");
        assert.equal(entry.engagementId, "engagement-2");
        assert.equal(entry.projectId, undefined);
        assert.equal(entry.minutes, 30);
        assert.equal(entry.rate, 200, "the replacement engagement's rate is inherited");
        assert.equal(entry.roundingRule, "half_hour");
      }
    }
  });

  it("keeps a conflicting scriptless correction refused until an engagement replaces it (D2)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base, body } = await incompatibleCorrection(submitter);
      const ledger = () => store.snapshot().timeEntries ?? [];
      const page = new Page(body);
      const scope = editorScope(page, "manual");
      assert.equal(placementChoice(page, scope, "engagement").value, "engagement-2");
      assert.equal(placementChoice(page, scope, "project").value, "project-1");
      assert.equal(namedControl(page, scope, "projectId").reason, INCOMPATIBLE_REASON);

      const emptied = await withScriptlessPage(async (browser) => {
        await browser.setContent(body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(emptied.controls.engagementId, "", "Client only submits the empty engagement value");
      assert.equal(emptied.controls.projectId, "project-1", "Website Refresh is retained");
      assert.equal(emptied.controls.minutes, "30");
      assert.equal(emptied.controls.rate, "", "the empty rate control travels with the correction");

      const unresolved = await send(base, { method: "POST", path: emptied.action, form: emptied.controls });
      assert.equal(unresolved.status, 400, `${submitter} refuses the unresolved conflict`);
      assert.equal(ledger().length, 0, "the ledger remains empty");
      const unresolvedPage = new Page(unresolved.body);
      const unresolvedScope = editorScope(unresolvedPage, "manual");
      assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").value, "engagement-2", "the previous engagement is retained");
      assert.equal(placementChoice(unresolvedPage, unresolvedScope, "project").value, "project-1");
      assert.equal(namedControl(unresolvedPage, unresolvedScope, "minutes").value, "30");
      assert.equal(occurrences(alertText(unresolvedPage), INCOMPATIBLE_REASON), 1);
      assert.equal(occurrences(alertText(unresolvedPage), "\n".repeat(0) + INCOMPATIBLE_REASON), 1);
      assert.equal(namedControl(unresolvedPage, unresolvedScope, "projectId").reason, INCOMPATIBLE_REASON);

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(unresolved.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(replaced.controls.engagementId, "engagement-1", "Spring Planning Review resolves the conflict");
      assert.equal(replaced.controls.projectId, "project-1");
      assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched in the editor");
      assert.equal(replaced.controls.minutes, "30");
      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the resolved conflict`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1, "exactly one entry is stored");
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-1");
      assert.equal(entry.projectId, "project-1");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.rate, 100, "the replacement project's engagement rate is inherited");
      assert.equal(entry.roundingRule, "quarter_hour");
    }
  });

  it("resolves a scriptless conflicting correction through the replacement engagement or Engagement only (D3)", async () => {
    // Confirm entry with the retained engagement and Retainer Review.
    const confirmed = await (async () => {
      const { store, base, body } = await incompatibleCorrection();
      const unresolved = await withScriptlessPage(async (browser) => {
        await browser.setContent(body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, "confirm");
      });
      const refused = await send(base, { method: "POST", path: unresolved.action, form: unresolved.controls });
      assert.equal(refused.status, 400);
      assert.equal((store.snapshot().timeEntries ?? []).length, 0);
      const chosen = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        assert.equal(await form.locator('[data-placement-select="engagement"]').inputValue(), "engagement-2");
        await form.locator('[data-placement-select="project"]').selectOption("project-3");
        return await serializeEditor(browser, "confirm");
      });
      assert.equal(chosen.controls.engagementId, "engagement-2");
      assert.equal(chosen.controls.projectId, "project-3");
      const saved = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(saved.status, 303);
      assert.equal(saved.headers.location, "/time");
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      return entries[0]!;
    })();
    assert.equal(confirmed.state, "confirmed");
    assert.equal(confirmed.engagementId, "engagement-2");
    assert.equal(confirmed.projectId, "project-3");
    assert.equal(confirmed.rate, 200);
    assert.equal(confirmed.roundingRule, "half_hour");

    // Save draft with Engagement only from a separate refused correction.
    const drafted = await (async () => {
      const { store, base, body } = await incompatibleCorrection();
      const unresolved = await withScriptlessPage(async (browser) => {
        await browser.setContent(body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, "draft");
      });
      const refused = await send(base, { method: "POST", path: unresolved.action, form: unresolved.controls });
      assert.equal(refused.status, 400);
      assert.equal((store.snapshot().timeEntries ?? []).length, 0);
      const chosen = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        await form.locator('[data-placement-select="project"]').selectOption("");
        return await serializeEditor(browser, "draft");
      });
      const saved = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(saved.status, 303);
      assert.equal(saved.headers.location, "/time");
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      return entries[0]!;
    })();
    assert.equal(drafted.state, "draft");
    assert.equal(drafted.engagementId, "engagement-2");
    assert.equal(drafted.projectId, undefined, "Engagement only leaves the project absent");
    assert.equal(drafted.rate, 200);
    assert.equal(drafted.roundingRule, "half_hour");
  });

  it("keeps the archived engagement unresolved through scriptless Client only retries until Annual replaces it (D1)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base } = await startApp({ seed: seedRetainerSite });
      const ledger = () => store.snapshot().timeEntries ?? [];
      assert.equal(ledger().length, 0, "the correction ledger starts empty");

      const opened = await zeroMinutesCorrection(store, base, true, "engagement-1");
      await store.setArchived("engagement", "engagement-1", true);

      const first = await withScriptlessPage(async (browser) => {
        await browser.setContent(opened);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("0");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(first.controls.engagementId, "", "Client only submits the empty engagement value");
      assert.equal(first.controls.minutes, "0");
      const refused = await send(base, { method: "POST", path: first.action, form: first.controls });
      assert.equal(refused.status, 400, `${submitter} refuses the zero-minutes Client only retry`);
      assert.equal(ledger().length, 0, "the refusal writes nothing");

      const page = new Page(refused.body);
      const scope = editorScope(page, "manual");
      assert.equal(placementChoice(page, scope, "engagement").value, "engagement-1", "the archived engagement is restored for redisplay");
      assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.deepEqual(
        placementOptionsOf(page, scope, "engagement").map((option) => [option.value, option.label, option.selectable]),
        [
          ["", "Client only", true],
          ["engagement-1", "Spring Planning Review (unavailable)", true],
          ["engagement-2", "Annual Advisory Retainer", true],
        ],
        "the unavailable choice stays selectable beside the replacement",
      );
      assert.equal(namedControl(page, scope, "rate").value, "", "the empty rate control stays empty");
      const minutes = fieldAssociation(page, scope, "minutes");
      assert.equal(minutes.invalid, true, "Minutes is marked invalid");
      assert.equal(minutes.reason, "minutes must be a whole number of at least 1.");
      assert.equal(namedControl(page, scope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
      const summary = alertText(page);
      assert.equal(occurrences(summary, "minutes must be a whole number of at least 1."), 1);
      assert.equal(occurrences(summary, UNAVAILABLE_ENGAGEMENT_REASON), 1);

      // The fixed script keeps the unavailable choice and the minutes error context.
      const probed = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
        await openRendered(browser, base, refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        const initial = await readEditor(browser);
        await form.locator('[data-field="minutes"]').fill("30");
        const edited = await readEditor(browser);
        const serialized = await serializeEditor(browser, submitter);
        return { initial, edited, serialized };
      });
      assert.deepEqual(probed.initial.selected, { client: "client-1", engagement: "engagement-1", project: "" });
      assert.equal(probed.initial.labels.engagement, "Spring Planning Review (unavailable)");
      assert.equal(probed.initial.rate, "");
      assert.equal(probed.initial.pendingEngagementId, "engagement-1");
      assert.deepEqual(probed.edited.selected, probed.initial.selected, "a Minutes edit keeps the unresolved engagement");
      assert.equal(probed.edited.rate, "", "a Minutes edit keeps the empty rate box");
      assert.equal(probed.serialized.controls.engagementId, "engagement-1");
      assert.equal(probed.serialized.controls.pendingEngagementId, "engagement-1");
      assert.equal(probed.serialized.controls.minutes, "30");

      const second = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(second.controls.engagementId, "", "Client only submits the empty engagement value again");
      assert.equal(second.controls.pendingEngagementId, "engagement-1", "the correction context names the retained engagement");
      assert.equal(second.controls.minutes, "30");
      assert.equal(second.controls.rate, "", "the empty rate control is left untouched");
      const stillRefused = await send(base, { method: "POST", path: second.action, form: second.controls });
      assert.equal(stillRefused.status, 400, `${submitter} refuses the unresolved Client only retry`);
      assert.equal(ledger().length, 0, "the refused retry writes nothing");
      const againPage = new Page(stillRefused.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "engagement").value, "engagement-1");
      assert.equal(placementChoice(againPage, againScope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.equal(namedControl(againPage, againScope, "rate").value, "", "the empty rate control stays empty");
      assert.equal(namedControl(againPage, againScope, "minutes").value, "30", "the entered minutes are preserved");
      assert.equal(namedControl(againPage, againScope, "engagementId").reason, UNAVAILABLE_ENGAGEMENT_REASON);
      assert.equal(occurrences(alertText(againPage), UNAVAILABLE_ENGAGEMENT_REASON), 1);

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(stillRefused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(replaced.controls.engagementId, "engagement-2", "the explicit replacement is submitted");
      assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched");
      assert.equal(replaced.controls.minutes, "30");
      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the deliberate replacement`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1, `${submitter} stores exactly one entry`);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, undefined, "the project stays unset");
      assert.equal(entry.date, "2026-12-18");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.kind, "prep");
      assert.equal(entry.type, "billable");
      assert.equal(entry.description, "Planning");
      assert.equal(entry.rate, 200, "the replacement engagement's rate is inherited");
      assert.equal(entry.roundingRule, "half_hour");
      assert.equal(entry.amount, 100, "30 minutes at $200 with half-hour rounding is $100.00");
    }
  });

  it("keeps a conflicting pair unresolved through scriptless Client only retries until Spring replaces Annual (D2)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base, body } = await incompatibleCorrection(submitter);
      const ledger = () => store.snapshot().timeEntries ?? [];
      assert.equal(ledger().length, 0, "the conflict ledger starts empty");

      const first = await withScriptlessPage(async (browser) => {
        await browser.setContent(body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("0");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(first.controls.engagementId, "", "Client only submits the empty engagement value");
      assert.equal(first.controls.projectId, "project-1", "Website Refresh is retained");
      assert.equal(first.controls.rate, "", "the empty rate control travels with the correction");
      const refused = await send(base, { method: "POST", path: first.action, form: first.controls });
      assert.equal(refused.status, 400, `${submitter} refuses the zero-minutes Client only retry`);
      assert.equal(ledger().length, 0, "the refusal writes nothing");

      const page = new Page(refused.body);
      const scope = editorScope(page, "manual");
      assert.equal(placementChoice(page, scope, "engagement").value, "engagement-2", "Annual is still selected");
      assert.equal(placementChoice(page, scope, "project").value, "project-1", "Website Refresh is still selected");
      assert.equal(placementChoice(page, scope, "project").label, "Website Refresh");
      assert.equal(namedControl(page, scope, "rate").value, "", "the empty rate control stays empty");
      const minutes = fieldAssociation(page, scope, "minutes");
      assert.equal(minutes.invalid, true, "Minutes is marked invalid");
      assert.equal(minutes.reason, "minutes must be a whole number of at least 1.");
      assert.equal(namedControl(page, scope, "projectId").reason, INCOMPATIBLE_REASON);
      const summary = alertText(page);
      assert.equal(occurrences(summary, "minutes must be a whole number of at least 1."), 1);
      assert.equal(occurrences(summary, INCOMPATIBLE_REASON), 1);

      const probed = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
        await openRendered(browser, base, refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        const initial = await readEditor(browser);
        await form.locator('[data-field="minutes"]').fill("30");
        const edited = await readEditor(browser);
        const serialized = await serializeEditor(browser, submitter);
        return { initial, edited, serialized };
      });
      assert.deepEqual(probed.initial.selected, { client: "client-1", engagement: "engagement-2", project: "project-1" });
      assert.equal(probed.initial.projectReason, INCOMPATIBLE_REASON);
      assert.equal(probed.initial.rate, "");
      assert.deepEqual(probed.edited.selected, probed.initial.selected, "a Minutes edit keeps the conflicting pair");
      assert.equal(probed.edited.rate, "");
      assert.equal(probed.serialized.controls.engagementId, "engagement-2");
      assert.equal(probed.serialized.controls.projectId, "project-1");
      assert.equal(probed.serialized.controls.minutes, "30");

      const second = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(second.controls.engagementId, "");
      assert.equal(second.controls.projectId, "project-1");
      assert.equal(second.controls.rate, "", "the empty rate control is left untouched");
      const stillRefused = await send(base, { method: "POST", path: second.action, form: second.controls });
      assert.equal(stillRefused.status, 400, `${submitter} refuses the unresolved conflict`);
      assert.equal(ledger().length, 0, "the refused retry writes nothing");
      const againPage = new Page(stillRefused.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "engagement").value, "engagement-2", "the previous engagement is restored");
      assert.equal(placementChoice(againPage, againScope, "project").value, "project-1", "the conflicting project survives");
      assert.equal(namedControl(againPage, againScope, "rate").value, "");
      assert.equal(namedControl(againPage, againScope, "projectId").reason, INCOMPATIBLE_REASON);
      assert.equal(occurrences(alertText(againPage), INCOMPATIBLE_REASON), 1);

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(stillRefused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(replaced.controls.engagementId, "engagement-1", "Spring resolves the conflict");
      assert.equal(replaced.controls.projectId, "project-1");
      assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched");
      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the resolved conflict`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1, `${submitter} stores exactly one entry`);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-1");
      assert.equal(entry.projectId, "project-1");
      assert.equal(entry.date, "2026-12-18");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.kind, "prep");
      assert.equal(entry.type, "billable");
      assert.equal(entry.description, "Planning");
      assert.equal(entry.rate, 100, "Spring's rate is inherited");
      assert.equal(entry.roundingRule, "quarter_hour");
      assert.equal(entry.amount, 50, "30 minutes at $100 with quarter-hour rounding is $50.00");
    }
  });

  it("keeps Spring unavailable while Annual and Support are offered and saves Annual (D3)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base } = await startApp({
        seed: async (seeded) => {
          await seedRetainerSite(seeded);
          await seeded.createEngagement({
            clientId: "client-1",
            name: "Support",
            hourlyRate: 125,
            roundingRule: "quarter_hour",
          });
        },
      });
      const ledger = () => store.snapshot().timeEntries ?? [];
      assert.equal(ledger().length, 0, "the D3 ledger starts empty");

      const opened = await zeroMinutesCorrection(store, base, true, "engagement-1");
      await store.setArchived("engagement", "engagement-1", true);
      const first = await withScriptlessPage(async (browser) => {
        await browser.setContent(opened);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("");
        await form.locator('[data-field="minutes"]').fill("0");
        return await serializeEditor(browser, submitter);
      });
      const refused = await send(base, { method: "POST", path: first.action, form: first.controls });
      assert.equal(refused.status, 400, `${submitter} refuses the zero-minutes Client only retry`);
      assert.equal(ledger().length, 0, "the refusal writes nothing");
      const page = new Page(refused.body);
      const scope = editorScope(page, "manual");
      assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review (unavailable)");
      assert.deepEqual(
        placementOptionsOf(page, scope, "engagement").map((option) => [option.value, option.label, option.selectable]),
        [
          ["", "Client only", true],
          ["engagement-1", "Spring Planning Review (unavailable)", true],
          ["engagement-2", "Annual Advisory Retainer", true],
          ["engagement-3", "Support", true],
        ],
        "both visible replacements are offered beside the unavailable choice",
      );
      assert.equal(namedControl(page, scope, "rate").value, "", "the empty rate control stays empty");

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(replaced.controls.engagementId, "engagement-2");
      assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched");
      assert.equal(replaced.controls.minutes, "30");
      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the replacement`);
      assert.equal(saved.headers.location, "/time");
      const entries = ledger();
      assert.equal(entries.length, 1, `${submitter} stores exactly one entry`);
      const entry = entries[0]!;
      assert.equal(entry.source, "manual");
      assert.equal(entry.state, submitter === "confirm" ? "confirmed" : "draft");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, undefined, "the project stays unset");
      assert.equal(entry.date, "2026-12-18");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.kind, "prep");
      assert.equal(entry.type, "billable");
      assert.equal(entry.description, "Planning");
      assert.equal(entry.rate, 200, "Annual's rate is inherited");
      assert.equal(entry.roundingRule, "half_hour");
      assert.equal(entry.amount, 100, "30 minutes at $200 with half-hour rounding is $100.00");
    }
  });
});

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

  it("D1: previews the precise start seconds of a changed end and confirms the serialized form", async () => {
    const { store, base } = await stoppedTimerWithStart(30);
    const edited = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      const initial = await readTimer(page);
      await form.locator('[data-field="description"]').fill("Revised");
      await form.locator("[data-end-time]").fill("09:23");
      const changed = await readTimer(page);
      const serialized = await serializeTimer(page, "confirmed");
      return { initial, changed, serialized };
    });
    assert.equal(edited.initial.startOffset, "30000", "the saved start's sub-minute offset is exposed");
    assert.equal(edited.initial.previewMinutes, "60 min");
    assert.equal(edited.initial.previewHours, "1 h");
    assert.equal(edited.initial.previewAmount, "$100.00");
    assert.equal(edited.changed.endTime, "09:23");
    assert.equal(edited.changed.minutesDisabled, true, "derived Minutes is excluded while the end differs");
    assert.equal(edited.changed.minutes, "22", "the 30-second start offset shortens the derived duration");
    assert.equal(edited.changed.previewMinutes, "22 min");
    assert.equal(edited.changed.previewHours, "0.25 h");
    assert.equal(edited.changed.previewAmount, "$25.00");
    assert.equal(edited.changed.noteHidden, false, "the correction note explains the derived minutes");
    assert.equal(edited.serialized.action, "/time/time-1");
    assert.equal(edited.serialized.controls.state, "confirmed");
    assert.equal(edited.serialized.controls.minutes, undefined, "disabled Minutes is not submitted");
    assert.equal(edited.serialized.controls.description, "Revised");
    assert.equal(edited.serialized.controls.endTime, "09:23");
    assert.equal(edited.serialized.controls.endDate, "2026-12-18");

    const reply = await send(base, {
      method: "POST",
      path: edited.serialized.action,
      form: edited.serialized.controls,
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.description, "Revised");
    assert.equal(saved.endedAt, localInstant(9, 23, 0));
    assert.equal(saved.minutes, 22);
    assert.equal(saved.hours, 0.25);
    assert.equal(saved.amount, 25);
  });

  it("D1: confirms the exact action=confirm payload of the precise start fixture", async () => {
    const { store, base } = await stoppedTimerWithStart(30);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: {
        id: "time-1",
        endDate: "2026-12-18",
        endTime: "09:23",
        minutes: "0",
        description: "Revised",
        action: "confirm",
      },
    });
    assert.equal(reply.status, 303, "a valid changed end supersedes the submitted Minutes");
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.description, "Revised");
    assert.equal(saved.endedAt, localInstant(9, 23, 0));
    assert.equal(saved.minutes, 22);
    assert.equal(saved.hours, 0.25);
    assert.equal(saved.amount, 25);
  });

  it("D2: restores the pending Minutes when the saved end returns and confirms it", async () => {
    const { store, base } = await stoppedTimerWithStart(0);
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      const initial = await readTimer(page);
      await form.locator('[data-field="minutes"]').fill("45");
      const pending = await readTimer(page);
      await form.locator("[data-end-time]").fill("09:30");
      const derived = await readTimer(page);
      await form.locator("[data-end-time]").fill("10:00");
      const restored = await readTimer(page);
      const serialized = await serializeTimer(page, "confirmed");
      return { initial, pending, derived, restored, serialized };
    });
    assert.equal(seen.initial.minutes, "60");
    assert.equal(seen.initial.minutesDisabled, false, "an unchanged end keeps Minutes editable");
    assert.equal(seen.pending.minutes, "45");
    assert.equal(seen.pending.previewMinutes, "45 min");
    assert.equal(seen.pending.previewHours, "0.75 h");
    assert.equal(seen.pending.previewAmount, "$75.00");
    assert.equal(seen.derived.endTime, "09:30");
    assert.equal(seen.derived.minutesDisabled, true, "a changed end shows a disabled derived value");
    assert.equal(seen.derived.minutes, "30");
    assert.equal(seen.derived.previewMinutes, "30 min");
    assert.equal(seen.derived.noteHidden, false);
    assert.equal(seen.restored.endTime, "10:00");
    assert.equal(seen.restored.minutes, "45", "the latest pending Minutes is restored, not the initial value");
    assert.equal(seen.restored.minutesDisabled, false);
    assert.equal(seen.restored.noteHidden, true, "the correction note hides when the saved end returns");
    assert.equal(seen.restored.previewMinutes, "45 min");
    assert.equal(seen.restored.previewHours, "0.75 h");
    assert.equal(seen.restored.previewAmount, "$75.00");
    assert.equal(seen.serialized.action, "/time/time-1");
    assert.equal(seen.serialized.controls.state, "confirmed");
    assert.equal(seen.serialized.controls.minutes, "45");
    assert.equal(seen.serialized.controls.endTime, "10:00");

    const reply = await send(base, {
      method: "POST",
      path: seen.serialized.action,
      form: seen.serialized.controls,
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.minutes, 45);
    assert.equal(saved.endedAt, localInstant(10, 0, 45), "the original end seconds are kept");
  });

  it("D3: keeps zero pending Minutes through an end change and refuses it on an unchanged end", async () => {
    const { store, base } = await stoppedTimerWithStart(0);
    const before = JSON.stringify(storedEntry(store, "time-1"));
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator('[data-field="minutes"]').fill("0");
      const zero = await readTimer(page);
      await form.locator("[data-end-time]").fill("09:30");
      const derived = await readTimer(page);
      await form.locator("[data-end-time]").fill("10:00");
      const restored = await readTimer(page);
      const serialized = await serializeTimer(page, "confirmed");
      return { zero, derived, restored, serialized };
    });
    assert.equal(seen.zero.minutes, "0", "the literal zero is kept");
    assert.equal(seen.zero.previewMinutes, "—", "zero minutes is unavailable in the calculation display");
    assert.equal(seen.zero.previewHours, "—");
    assert.equal(seen.zero.previewAmount, "—");
    assert.equal(seen.derived.minutes, "30");
    assert.equal(seen.derived.minutesDisabled, true);
    assert.equal(seen.restored.minutes, "0", "zero is restored without a numeric fallback");
    assert.equal(seen.restored.minutesDisabled, false);
    assert.equal(seen.restored.noteHidden, true);
    assert.equal(seen.restored.previewMinutes, "—");
    assert.equal(seen.restored.previewHours, "—");
    assert.equal(seen.restored.previewAmount, "—");
    assert.equal(seen.serialized.controls.minutes, "0");
    assert.equal(seen.serialized.controls.endTime, "10:00");

    const refused = await send(base, {
      method: "POST",
      path: seen.serialized.action,
      form: seen.serialized.controls,
    });
    assert.equal(refused.status, 400, "zero minutes is refused when the end is unchanged");
    const page = new Page(refused.body);
    const scope = editorScope(page, "timer");
    assert.equal(attrOf(scope, "action"), "/time/time-1");
    const association = fieldAssociation(page, scope, "minutes");
    assert.equal(association.invalid, true, "the Minutes control is marked invalid");
    assert.equal(
      association.reason,
      "minutes must be a whole number of at least 1.",
      "the accessible description resolves to the visible minutes reason",
    );
    const control = (field: string) =>
      page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
    assert.equal(attrOf(control("minutes"), "value"), "0", "the submitted zero is retained");
    assert.equal(attrOf(control("description"), "value"), "Original");
    assert.match(alertText(page), /minutes must be a whole number of at least 1\./);
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the stored draft is unchanged");

    const retried = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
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
      const state = await readTimer(browser);
      const serialized = await serializeTimer(browser, "confirmed");
      return { state, serialized };
    });
    assert.equal(retried.state.minutes, "0", "the refused pending Minutes is initialized");
    assert.equal(retried.state.minutesDisabled, false);
    assert.equal(retried.state.previewMinutes, "—");
    assert.equal(retried.state.previewHours, "—");
    assert.equal(retried.state.previewAmount, "—");
    assert.equal(retried.serialized.controls.minutes, "0");
    const again = await send(base, {
      method: "POST",
      path: retried.serialized.action,
      form: retried.serialized.controls,
    });
    assert.equal(again.status, 400, "the refused zero is refused again");
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the ledger stays unchanged");
  });

  it("D1: refuses a blank Minutes confirmation and D2 confirms the correction on the reopened store", async () => {
    const app = await stoppedTimerWithStart(0);
    const original = storedEntry(app.store, "time-1")!;
    const before = JSON.stringify(original);
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, app.base, "/time/time-1");
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator('[data-field="minutes"]').fill("");
      const blank = await readTimer(browser);
      await form.locator("[data-end-time]").fill("09:30");
      const derived = await readTimer(browser);
      await form.locator("[data-end-time]").fill("10:00");
      const restored = await readTimer(browser);
      const serialized = await serializeTimer(browser, "confirmed");
      return { blank, derived, restored, serialized };
    });
    assert.equal(seen.blank.minutes, "", "the cleared Minutes is kept blank");
    assert.equal(seen.blank.minutesDisabled, false, "an unchanged end keeps the cleared Minutes editable");
    assert.equal(seen.blank.previewMinutes, "—", "a blank Minutes has no calculable duration");
    assert.equal(seen.blank.previewHours, "—");
    assert.equal(seen.blank.previewAmount, "—");
    assert.equal(seen.derived.minutes, "30");
    assert.equal(seen.derived.minutesDisabled, true);
    assert.equal(seen.restored.minutes, "", "the blank Minutes returns when the saved end returns");
    assert.equal(seen.restored.minutesDisabled, false);
    assert.equal(seen.restored.endTime, "10:00");
    assert.equal(seen.restored.previewMinutes, "—");
    assert.equal(seen.restored.previewHours, "—");
    assert.equal(seen.restored.previewAmount, "—");
    assert.equal(seen.serialized.action, "/time/time-1");
    assert.equal(seen.serialized.controls.state, "confirmed");
    assert.equal(seen.serialized.controls.minutes, "", "the complete editor submits the blank Minutes");
    assert.equal(seen.serialized.controls.endTime, "10:00");

    const refused = await send(app.base, {
      method: "POST",
      path: seen.serialized.action,
      form: seen.serialized.controls,
    });
    assert.equal(refused.status, 400, "a blank Minutes cannot confirm the draft");
    const page = new Page(refused.body);
    const scope = editorScope(page, "timer");
    assert.equal(attrOf(scope, "action"), "/time/time-1", "the refusal keeps the concrete destination");
    const association = fieldAssociation(page, scope, "minutes");
    assert.equal(association.invalid, true, "the blank Minutes control is marked invalid");
    assert.equal(
      association.reason,
      "minutes must be a whole number of at least 1.",
      "the accessible description resolves to the visible minutes reason",
    );
    const control = (field: string) =>
      page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
    const endTime = page
      .descendants(scope)
      .find((element) => attrOf(element, "name") === "endTime");
    assert.equal(attrOf(control("minutes"), "value"), "", "the blank Minutes field is retained");
    assert.equal(attrOf(control("description"), "value"), "Original", "the saved description is retained");
    assert.equal(attrOf(endTime, "value"), "10:00", "the saved 10:00 end is retained");
    assert.match(alertText(page), /minutes must be a whole number of at least 1\./);

    await app.server.close();
    await app.store.close();
    const reopened = await startApp({ directory: app.directory, clock: app.clock });
    assert.equal(
      JSON.stringify(storedEntry(reopened.store, "time-1")),
      before,
      "the reopened store keeps Original, 60 minutes, 1 hour, $100 and its original timestamps as a draft",
    );
    const survived = storedEntry(reopened.store, "time-1")!;
    assert.equal(survived.state, "draft");
    assert.equal(survived.minutes, 60);
    assert.equal(survived.hours, 1);
    assert.equal(survived.amount, 100);

    const retried = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.route(`${reopened.base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/time/time-1") {
          await route.fulfill({ status: 400, body: refused.body, contentType: "text/html; charset=utf-8" });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        if (url.pathname === "/favicon.ico") {
          await route.fulfill({ status: 204, body: "" });
          return;
        }
        await route.abort();
      });
      await browser.goto(`${reopened.base}/time/time-1`, { waitUntil: "load" });
      const initialized = await readTimer(browser);
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator('[data-field="minutes"]').fill("45");
      const corrected = await readTimer(browser);
      const serialized = await serializeTimer(browser, "confirmed");
      return { initialized, corrected, serialized };
    });
    assert.equal(retried.initialized.minutes, "", "the refused blank Minutes is initialized");
    assert.equal(retried.initialized.minutesDisabled, false);
    assert.equal(retried.initialized.endTime, "10:00");
    assert.equal(retried.initialized.previewMinutes, "—");
    assert.equal(retried.initialized.previewHours, "—");
    assert.equal(retried.initialized.previewAmount, "—");
    assert.equal(retried.corrected.minutes, "45");
    assert.equal(retried.corrected.previewMinutes, "45 min");
    assert.equal(retried.corrected.previewHours, "0.75 h");
    assert.equal(retried.corrected.previewAmount, "$75.00");
    assert.equal(retried.serialized.controls.minutes, "45");
    const confirmed = await send(reopened.base, {
      method: "POST",
      path: retried.serialized.action,
      form: retried.serialized.controls,
    });
    assert.equal(confirmed.status, 303);
    assert.equal(confirmed.headers.location, "/time");
    const saved = storedEntry(reopened.store, "time-1")!;
    assert.equal(saved.id, original.id);
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.minutes, 45);
    assert.equal(saved.hours, 0.75);
    assert.equal(saved.amount, 75);
    assert.equal(saved.endedAt, localInstant(10, 0, 45), "the original end instant and its seconds are kept");
  });

  it("D3: confirms a changed end with an explicit blank Minutes and omits the disabled control", async () => {
    const { store, base } = await stoppedTimerWithStart(0);
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, base, "/time/time-1");
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator('[data-field="minutes"]').fill("");
      await form.locator("[data-end-time]").fill("09:30");
      const derived = await readTimer(browser);
      const serialized = await serializeTimer(browser, "confirmed");
      return { derived, serialized };
    });
    assert.equal(seen.derived.endTime, "09:30");
    assert.equal(seen.derived.minutesDisabled, true, "a changed end shows a disabled derived Minutes");
    assert.equal(seen.derived.minutes, "30");
    assert.equal(seen.derived.previewMinutes, "30 min");
    assert.equal(seen.derived.previewHours, "0.5 h");
    assert.equal(seen.derived.previewAmount, "$50.00");
    assert.equal(
      "minutes" in seen.serialized.controls,
      false,
      "the disabled derived Minutes is not submitted",
    );
    const reply = await send(base, {
      method: "POST",
      path: seen.serialized.action,
      form: { ...seen.serialized.controls, minutes: "" },
    });
    assert.equal(reply.status, 303, "a changed end supersedes the explicit blank Minutes");
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.endedAt, localInstant(9, 30, 0));
    assert.equal(saved.minutes, 30);
    assert.equal(saved.hours, 0.5);
    assert.equal(saved.amount, 50);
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
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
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

/** The reason and remedy an archived submitted project reports, verbatim. */
const UNAVAILABLE_PROJECT_REASON =
  "Website Refresh is unavailable. Choose another project or select Engagement only.";

/** How many separate times one phrase is read in a piece of page text. */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}
