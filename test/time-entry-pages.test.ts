/**
 * The two dedicated Time entry pages: `/new/time-entry` (Log time) and the
 * committed `/time/time-N` review page, driven through a registered server, a
 * real temporary store and one shared mutable clock.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FormError, renderFormError, trustedScriptHash } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { timeRoutes } from "../src/time-routes.ts";
import { openStore, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import {
  VIEWPORT_HEIGHT,
  computedColorAlpha,
  computedPixel,
  launchChromium,
  withDetachedPage,
  type BrowserPage,
} from "./browser-styles.ts";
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
    if (url.pathname === "/new/time-entry" && route.request().method() === "GET") {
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
    };
  });
}

/** The two Engagement messages a refused manual correction shows, verbatim. */
const ENGAGEMENT_CHOICE_REASON = "Choose an engagement for this client.";
const ENGAGEMENT_INSTRUCTION = "Choose an engagement for Northwind Advisory.";

/** What the open manual editor shows beside its refused Engagement field. */
interface BrowserGrouping {
  readonly action: string;
  readonly instruction: string;
  readonly instructionsShown: number;
  readonly engagementReason: string;
  readonly engagementReasonCount: number;
  readonly engagementInvalid: boolean;
  readonly minutesReason: string | null;
  readonly reasonGrouped: boolean;
  readonly instructionGrouped: boolean;
  readonly reasonFollowsSelector: boolean;
  readonly instructionFollowsSelector: boolean;
  readonly reasonBeforeProject: boolean;
  readonly instructionBeforeProject: boolean;
  readonly insideViewport: boolean;
}

/**
 * The refused manual editor's Engagement guidance as the browser lays it out:
 * the control's own accessible reason, the client-specific instruction, and
 * where each sits relative to the selector and the optional Project label.
 */
async function readRefusedGrouping(page: BrowserPage): Promise<BrowserGrouping> {
  const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
  return await form.evaluate((node) => {
    const root = node as HTMLFormElement;
    const words = (element: Element | null): string =>
      element === null ? "" : ((element as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
    const visible = (element: Element | null): boolean =>
      element !== null && (element as HTMLElement).getClientRects().length > 0;
    const engagement = root.querySelector('[data-placement-select="engagement"]');
    const project = root.querySelector('[data-placement-select="project"]');
    if (engagement === null || project === null) throw new Error("the placement selectors are shown");
    const projectLabel = root.querySelector(`label[for="${project.id}"]`);
    // The nearest wrapper around Engagement that holds no part of Project is
    // the field group the two messages are expected to sit inside.
    let group: Element | null = engagement;
    while (group.parentElement !== null && !group.parentElement.contains(project)) group = group.parentElement;
    const reasonOf = (control: Element, field: string): Element | null => {
      const tokens = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((token) => token !== "");
      for (const token of tokens) {
        const target = root.querySelector(`#${CSS.escape(token)}`);
        if (target !== null && target.getAttribute("data-field-error") === field) return target;
      }
      return null;
    };
    const minutesControl = root.querySelector('[data-field="minutes"]');
    const engagementReason = reasonOf(engagement, "engagementId");
    const minutesReason = minutesControl === null ? null : reasonOf(minutesControl, "minutes");
    const instruction = root.querySelector("[data-placement-prerequisite]");
    const wanted = "Choose an engagement for Northwind Advisory.";
    const shown = root.innerText.split(wanted).length - 1;
    const groupText = group === null ? "" : ((group as HTMLElement).innerText ?? "");
    const shownReason = groupText.split("Choose an engagement for this client.").length - 1;
    const box = (element: Element): DOMRect => element.getBoundingClientRect();
    const engagementBox = box(engagement);
    const projectLabelBox = projectLabel === null ? null : box(projectLabel);
    const reasonBox = engagementReason === null ? null : box(engagementReason);
    const instructionBox = instruction === null ? null : box(instruction);
    const instructionShown = visible(instruction);
    return {
      action: root.getAttribute("action") ?? "",
      instruction: instructionShown ? words(instruction) : "",
      instructionsShown: shown,
      engagementReason: visible(engagementReason) ? words(engagementReason) : "",
      engagementReasonCount: shownReason,
      engagementInvalid: engagement.getAttribute("aria-invalid") === "true",
      minutesReason: minutesReason === null ? null : words(minutesReason),
      reasonGrouped: engagementReason !== null && group !== null && group.contains(engagementReason),
      instructionGrouped: instruction !== null && group !== null && group.contains(instruction),
      reasonFollowsSelector: reasonBox !== null && reasonBox.top >= engagementBox.bottom - 1,
      instructionFollowsSelector: instructionShown && instructionBox !== null && instructionBox.top >= engagementBox.bottom - 1,
      reasonBeforeProject: projectLabelBox !== null && reasonBox !== null && reasonBox.bottom <= projectLabelBox.top + 1,
      instructionBeforeProject:
        projectLabelBox !== null && instructionShown && instructionBox !== null && instructionBox.bottom <= projectLabelBox.top + 1,
      insideViewport:
        reasonBox !== null &&
        instructionBox !== null &&
        [reasonBox, instructionBox].every((one) => one.left >= -0.5 && one.right <= window.innerWidth + 0.5),
    };
  });
}

/** The browser's own reading of a refused editor's Engagement grouping. */
function assertVisibleGrouping(grouping: BrowserGrouping): void {
  assert.equal(grouping.engagementReason, ENGAGEMENT_CHOICE_REASON, "the Engagement reason is visible");
  assert.equal(grouping.engagementInvalid, true, "Engagement is marked invalid in the browser");
  assert.equal(grouping.instruction, ENGAGEMENT_INSTRUCTION, "the instruction is visible with the client name");
  assert.equal(grouping.instructionsShown, 1, "the instruction is shown once in the refused editor");
  assert.equal(grouping.engagementReasonCount, 1, "the Engagement field group shows its reason once");
  assert.equal(grouping.reasonGrouped, true, "the Engagement reason stays inside Engagement's field group");
  assert.equal(grouping.instructionGrouped, true, "the instruction stays inside Engagement's field group");
  assert.equal(grouping.reasonFollowsSelector, true, "the reason sits below the Engagement selector");
  assert.equal(grouping.instructionFollowsSelector, true, "the instruction sits below the Engagement selector");
  assert.equal(grouping.reasonBeforeProject, true, "the reason finishes before the Project label");
  assert.equal(grouping.instructionBeforeProject, true, "the instruction finishes before the Project label");
  assert.equal(grouping.insideViewport, true, "both messages fit the phone viewport");
}

/** One control's invalid mark and the visible reason its own aria-describedby names. */
function controlReason(
  page: Page,
  control: PageElement,
  field: string,
): { readonly invalid: boolean; readonly reason: string } {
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

/** True when a message shares a wrapper with its control and never with the next field. */
function groupedWith(
  page: Page,
  message: PageElement,
  control: PageElement,
  outsider: PageElement,
): boolean {
  return message.ancestors.some(
    (ancestor) => page.descendants(ancestor).includes(control) && !page.descendants(ancestor).includes(outsider),
  );
}

/**
 * The refused manual editor's Engagement grouping as parsed from its 400 body:
 * the retained details, the accessible reasons and the reading order of the
 * client-specific instruction and the Engagement reason before optional Project.
 */
function assertGroupedRefusal(
  body: string,
  expected: { readonly minutes: string; readonly minutesReason: boolean },
): { readonly selected: Readonly<Record<string, string>>; readonly labels: Readonly<Record<string, string>> } {
  const page = new Page(body);
  const scope = editorScope(page, "manual");
  assert.equal(attrOf(scope, "action"), "/new/time-entry", "the refused form keeps its own POST target");
  const editor = readMarkupEditor(page, scope);
  assert.equal(editor.selected.clientId, "client-1", "the refused client is retained");
  assert.equal(editor.labels.client, "Northwind Advisory", "Client names the submitted client");
  assert.equal(editor.selected.engagementId, "", "Engagement keeps the empty choice");
  assert.equal(editor.labels.engagement, "Choose an engagement", "Engagement shows its empty choice");
  assert.equal(editor.selected.projectId, "", "Project starts Unassigned");
  assert.equal(editor.labels.project, "Unassigned", "Project keeps Unassigned");
  assert.equal(namedControl(page, scope, "minutes").value, expected.minutes, "the submitted minutes are retained");
  assert.equal(editor.labels.kind, "Prep", "Kind is retained");
  assert.equal(editor.labels.type, "Billable", "Type is retained");
  assert.equal(namedControl(page, scope, "description").value, "Planning", "the description is retained");
  assert.equal(namedControl(page, scope, "rate").value, "", "the rate stays blank");

  const engagement = page.descendants(scope).find((element) => attrOf(element, "data-placement-select") === "engagement");
  const project = page.descendants(scope).find((element) => attrOf(element, "data-placement-select") === "project");
  assert.ok(engagement !== undefined && project !== undefined, "the refusal shows both placement selectors");
  const projectLabel = page
    .descendants(scope)
    .find((element) => element.tag === "label" && attrOf(element, "for") === project.id);
  assert.ok(projectLabel !== undefined, "the refusal labels Project");
  assert.equal(visibleText(projectLabel), "Project (optional)", "Project is labelled optional");

  const engagementCheck = controlReason(page, engagement, "engagementId");
  assert.equal(engagementCheck.invalid, true, "Engagement is marked invalid");
  assert.equal(engagementCheck.reason, ENGAGEMENT_CHOICE_REASON, "Engagement's own reason is its accessible description");
  const engagementReason = page
    .descendants(scope)
    .find((element) => attrOf(element, "data-field-error") === "engagementId");
  assert.ok(engagementReason !== undefined, "the refusal renders the Engagement reason");
  if (expected.minutesReason) {
    const minutes = page.descendants(scope).find((element) => attrOf(element, "data-field") === "minutes");
    assert.ok(minutes !== undefined, "the editor shows a Minutes control");
    const minutesCheck = controlReason(page, minutes, "minutes");
    assert.equal(minutesCheck.invalid, true, "Minutes is marked invalid");
    assert.equal(minutesCheck.reason, "minutes must be a whole number of at least 1.", "Minutes carries its own reason");
  }

  const instruction = page
    .descendants(scope)
    .find((element) => element.attrs.some((entry) => entry.name === "data-placement-prerequisite"));
  assert.ok(instruction !== undefined, "the refusal keeps the engagement instruction");
  const shownPrompts = page
    .descendants(instruction)
    .filter((element) =>
      element.attrs.some((entry) => entry.name === "data-prereq-for" || entry.name === "data-prereq-empty"),
    );
  const visiblePrompts = shownPrompts.filter(
    (element) => !element.attrs.some((entry) => entry.name === "hidden"),
  );
  assert.equal(visiblePrompts.length, 1, "exactly one instruction is visible");
  assert.equal(visibleText(visiblePrompts[0]), ENGAGEMENT_INSTRUCTION, "the visible instruction names the submitted client");
  assert.equal(
    occurrences(visibleText(scope), ENGAGEMENT_INSTRUCTION),
    1,
    "the instruction is shown once across the refused editor",
  );
  assert.equal(groupedWith(page, engagementReason, engagement, projectLabel), true, "the reason shares Engagement's field group");
  assert.equal(groupedWith(page, instruction, engagement, projectLabel), true, "the instruction shares Engagement's field group");
  const order = page.elements;
  for (const message of [engagementReason, instruction]) {
    assert.ok(order.indexOf(engagement) < order.indexOf(message), "the guidance follows the Engagement selector");
    assert.ok(order.indexOf(message) < order.indexOf(projectLabel), "the guidance precedes Project (optional)");
  }
  return editor;
}

/** The manual editor's placement and field labels as parsed from a response body. */
function readMarkupEditor(page: Page, scope: PageElement): {
  readonly selected: Readonly<Record<string, string>>;
  readonly labels: Readonly<Record<string, string>>;
} {
  const selected: Record<string, string> = {};
  const labels: Record<string, string> = {};
  for (const key of ["client", "engagement", "project"]) {
    const choice = placementChoice(page, scope, key);
    selected[`${key}Id`] = choice.value;
    labels[key] = choice.label;
  }
  for (const field of ["kind", "type"]) {
    const control = page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
    assert.ok(control !== undefined, `the editor shows a ${field} control`);
    const chosen = page
      .descendants(control)
      .find((element) => element.attrs.some((entry) => entry.name === "selected"));
    labels[field] = visibleText(chosen);
  }
  return { selected, labels };
}

/**
 * The scriptless amount card as a person sees it: row visibility is read
 * before any text is read, so a hidden figure never counts as evidence.
 */
async function readScriptlessCard(page: BrowserPage): Promise<{
  readonly liveVisible: boolean;
  readonly neutralVisible: boolean;
  readonly neutralText: string;
  readonly multiplier: string;
  readonly amount: string;
  readonly submittedVisible: boolean;
  readonly submittedText: string;
  readonly submittedMinutes: string;
  readonly submittedHours: string;
  readonly submittedRule: string;
  readonly submittedMultiplier: string;
  readonly submittedAmount: string;
  readonly sourceVisible: boolean;
  readonly source: string;
  readonly currentRule: string;
  readonly currentHours: string;
  readonly link: string | null;
  readonly helpVisible: boolean;
  readonly help: string;
  readonly rate: string;
}> {
  const visible = async (selector: string): Promise<boolean> => {
    const locator = page.locator(selector).first();
    return (await locator.count()) > 0 && (await locator.isVisible());
  };
  const textOf = async (selector: string): Promise<string> => {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) return "";
    return (await locator.innerText()).replace(/\s+/g, " ").trim();
  };
  const liveVisible = await visible("[data-preview-row]");
  const neutralVisible = await visible("[data-amount-neutral]");
  const submittedVisible = await visible("[data-submitted-calc]");
  const sourceVisible = await visible("[data-rate-source]");
  const helpLocator = page.locator("[data-rate-help]").first();
  const helpVisible = (await helpLocator.count()) > 0 && (await helpLocator.isVisible());
  const ruleRow = await page.locator("[data-preview-rule-row]").first().evaluate((node) => {
    const root = node as HTMLElement;
    const shown = (element: Element): boolean =>
      (element as HTMLElement).getClientRects().length > 0 &&
      getComputedStyle(element).display !== "none" &&
      (element.parentElement === null || getComputedStyle(element.parentElement).display !== "none");
    const texts = Array.from(root.querySelectorAll("[data-current-rule], [data-preview-rule]"))
      .filter((element) => shown(element))
      .map((element) => (element as HTMLElement).innerText.replace(/\s+/g, " ").trim())
      .filter((text) => text !== "");
    const anchors = Array.from(root.querySelectorAll("a"))
      .filter((anchor) => shown(anchor))
      .map((anchor) => (anchor as HTMLElement).innerText.replace(/\s+/g, " ").trim());
    const picked = anchors.length === 0 ? "" : anchors.join(" · ");
    return { rule: texts.join(" ").trim(), link: picked };
  });
  const hoursValue = page.locator("[data-current-hours] .te-hours-value").first();
  const hoursDash = page.locator("[data-current-hours] .te-hours-dash").first();
  const visibleHours = async (): Promise<string> => {
    const valueShown = (await hoursValue.count()) > 0 && (await hoursValue.isVisible());
    if (valueShown) return (await hoursValue.innerText()).replace(/\s+/g, " ").trim();
    const dashShown = (await hoursDash.count()) > 0 && (await hoursDash.isVisible());
    return dashShown ? (await hoursDash.innerText()).replace(/\s+/g, " ").trim() : "";
  };
  const currentHours = await visibleHours();
  const liveMultiplier = await textOf("[data-preview-row] [data-preview-multiplier]");
  const liveAmount = await textOf("[data-preview-row] [data-preview-amount]");
  const neutralText = neutralVisible ? await textOf("[data-amount-neutral]") : "";
  const submitted = async (selector: string): Promise<string> =>
    submittedVisible ? await textOf(selector) : "";
  return {
    liveVisible,
    neutralVisible,
    neutralText,
    multiplier: liveVisible ? liveMultiplier : "",
    amount: liveVisible ? liveAmount : "",
    submittedVisible,
    submittedText: submittedVisible ? await textOf("[data-submitted-calc]") : "",
    submittedMinutes: await submitted("[data-submitted-minutes]"),
    submittedHours: await submitted("[data-submitted-hours]"),
    submittedRule: await submitted("[data-submitted-rule]"),
    submittedMultiplier: await submitted("[data-submitted-multiplier]"),
    submittedAmount: await submitted("[data-submitted-amount]"),
    sourceVisible,
    source: sourceVisible ? await textOf("[data-rate-source]") : "",
    currentRule: ruleRow.rule,
    currentHours,
    link: ruleRow.link === "" ? null : ruleRow.link,
    helpVisible,
    help: helpVisible ? (await helpLocator.innerText()).replace(/\s+/g, " ").trim() : "",
    rate: await page.locator("[data-rate-input]").first().inputValue(),
  };
}

/** Open one rendered response in the scriptless browser fixture with the shared sheet. */
async function openScriptless(body: string, page: BrowserPage): Promise<void> {
  await page.setContent(body.replace("</head>", `<style>${UI_STYLE}</style></head>`));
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
async function withScriptlessPage<T>(
  callback: (page: BrowserPage) => Promise<T> | T,
  options: { readonly width?: number; readonly theme?: "light" | "dark" } = {},
): Promise<T> {
  const browser = await launchChromium();
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: options.width ?? 1366, height: VIEWPORT_HEIGHT },
    ...(options.theme === undefined ? {} : { colorScheme: options.theme }),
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
  readonly ruleRow: string;
  readonly rate: string;
  readonly multiplier: string;
  readonly amount: string;
  readonly state: string;
  readonly source: string;
  readonly sourceVisible: boolean;
  readonly help: string;
  readonly helpVisible: boolean;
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
    const helpNode = root.querySelector("[data-rate-help]");
    const helpVisible = helpNode !== null && helpNode.getClientRects().length > 0;
    const help = helpVisible ? (helpNode as HTMLElement).innerText.replace(/\s+/g, " ").trim() : "";
    const ruleRowNode = root.querySelector("[data-preview-rule-row]");
    const ruleRow = (ruleRowNode as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "";
    const links = Array.from(root.querySelectorAll("a")).map((anchor) => ({
      name: (anchor.textContent ?? "").trim(),
      href: anchor.getAttribute("href") ?? "",
      visible: !anchor.hidden && anchor.getClientRects().length > 0,
    }));
    return {
      minutes: text("[data-preview-minutes]"),
      hours: text("[data-preview-hours]"),
      rule: text("[data-preview-rule]"),
      ruleRow,
      rate: rateInput === null ? "" : rateInput.value,
      multiplier: text("[data-preview-multiplier]"),
      amount: text("[data-preview-amount]"),
      state: root.querySelector("[data-preview-amount]")?.getAttribute("data-state") ?? "",
      source,
      sourceVisible: sourceNode !== null && sourceNode.getClientRects().length > 0,
      help,
      helpVisible,
      links,
    };
  });
}

/** The pricing fixture D1 names: Northwind, Annual at 200 with quarter hour and Spring at 100 with none. */
async function seedPricingSite(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind" });
  await store.createEngagement({ clientId: "client-1", name: "Annual", hourlyRate: 200, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-1", name: "Spring", hourlyRate: 100, roundingRule: "none" });
}

/** D1: an empty or typed rate keeps its literal text through refusals and saves the right price. */
/** The approved Mockup hierarchy: Birch Studio at 120, Survey unpriced and Build at 80. */
async function seedBirchSite(store: Store): Promise<void> {
  await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
  await store.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "none" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 80, roundingRule: "none" });
}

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
        assert.equal(namedControl(datePage, dateScope, "date").reason, "Choose a date.");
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

  it("D2: the live card follows Spring, Annual, Survey and a cleared engagement without losing the entered minutes", async () => {
    const { base } = await startApp({
      seed: async (seeded) => {
        await seedRetainerSite(seeded);
        await seeded.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "none" });
      },
    });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("20");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      const spring = await readAmountCard(browser);
      assert.equal(spring.rule, "Nearest quarter hour", "Spring rounds to the quarter hour");
      assert.equal(spring.source, "Engagement rate · $100.00 per hour Spring Planning Review", "Spring names its own rate and owner");
      assert.deepEqual(
        spring.links.filter((link) => link.visible).map((link) => ({ name: link.name, href: link.href })),
        [{ name: "Spring Planning Review", href: "/engagements/engagement-1" }],
        "Spring's own link is the visible one",
      );
      assert.equal(spring.hours, "0.25 h", "twenty minutes at quarter-hour rounding is 0.25 h");
      assert.equal(spring.amount, "$25.00", "a quarter hour at $100.00 is $25.00");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      const annual = await readAmountCard(browser);
      assert.equal(annual.rule, "Nearest half hour", "Annual rounds to the half hour");
      assert.equal(annual.source, "Engagement rate · $200.00 per hour Annual Advisory Retainer", "Annual names its own rate and owner");
      assert.deepEqual(
        annual.links.filter((link) => link.visible).map((link) => ({ name: link.name, href: link.href })),
        [{ name: "Annual Advisory Retainer", href: "/engagements/engagement-2" }],
        "Annual's own link is the visible one",
      );
      assert.equal(annual.minutes, "20 min", "the entered minutes stay shown");
      assert.equal(annual.hours, "0.5 h", "twenty minutes at half-hour rounding is half an hour");
      assert.equal(annual.multiplier, "0.5 h × $200.00", "the multiplier uses Annual's rate");
      assert.equal(annual.amount, "$100.00", "half an hour at $200.00 is $100.00");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-3");
      const survey = await readAmountCard(browser);
      assert.equal(survey.rule, "Exact minutes", "Survey keeps exact minutes");
      assert.equal(survey.source, "No rate set Survey", "an unpriced engagement names its own unpriced status");
      assert.equal(survey.hours, "0.33 h", "twenty exact minutes is a third of an hour");
      assert.equal(survey.multiplier, "No hourly rate", "the amount row reads no hourly rate");
      assert.equal(survey.amount, "No rate set", "an unpriced pair claims no rate");
      assert.equal(survey.state, "unpriced", "the amount is marked unpriced");
      assert.ok(
        survey.help.includes("Leaving the rate blank keeps this entry unpriced."),
        "the help explains that a blank rate leaves the entry unpriced",
      );
      await form.locator('[data-placement-select="engagement"]').selectOption("");
      const cleared = await readAmountCard(browser);
      assert.equal(cleared.rule, "Choose an engagement to see its rounding rule.", "clearing restores the pending rule");
      assert.equal(cleared.source, "Choose an engagement for this client.", "clearing restores the client-specific prompt");
      assert.ok(
        cleared.help.startsWith("Choose an engagement to see its applicable rate."),
        "clearing restores the applicable-rate selection help",
      );
      assert.equal(cleared.minutes, "20 min", "clearing keeps the entered minutes");
      assert.equal(cleared.hours, "—", "clearing shows a rounded dash");
      assert.equal(cleared.multiplier, "—", "clearing shows a multiplier dash");
      assert.equal(cleared.amount, "—", "clearing shows an amount dash");
      assert.equal(cleared.links.filter((link) => link.visible).length, 0, "no engagement link shows while cleared");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      const restored = await readAmountCard(browser);
      assert.equal(restored.rule, "Nearest half hour", "re-selecting Annual restores its rule");
      assert.equal(restored.amount, "$100.00", "re-selecting Annual restores its total before saving");
      assert.equal(restored.minutes, "20 min", "the entered minutes stay through every transition");
    });
  });

  it("D1: the live card names the inherited retainer price and keeps Hourly rate's help visible across an override", async () => {
    const { base } = await startApp({ seed: seedRetainerSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="client"]').selectOption("client-1");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-field="minutes"]').fill("30");
      const placement = await form.evaluate((node) => {
        const root = node as HTMLFormElement;
        const placement = root.querySelector("[data-placement-group]");
        if (!(placement instanceof HTMLElement)) return null;
        const controls = Array.from(placement.querySelectorAll("select, input, button"));
        const controlsBottom = controls.reduce(
          (lowest, control) => Math.max(lowest, control.getBoundingClientRect().bottom),
          Number.NEGATIVE_INFINITY,
        );
        const eng = root.querySelector('[data-placement-select="engagement"]')!;
        const proj = root.querySelector('[data-placement-select="project"]')!;
        return {
          controlsBottom,
          projectBeside: proj.getBoundingClientRect().left > eng.getBoundingClientRect().right - 1,
          dateTop: root.querySelector('[data-field="date"]')?.getBoundingClientRect().top ?? Number.NaN,
          minutesTop: root.querySelector('[data-field="minutes"]')?.getBoundingClientRect().top ?? Number.NaN,
        };
      });
      assert.ok(placement !== null, "the manual form renders one placement group");
      assert.equal(placement.projectBeside, true, "optional Project sits beside Engagement on the desktop");
      assert.ok(placement.controlsBottom <= placement.dateTop, "the Date field follows the placement controls in the same field grid");
      assert.ok(placement.controlsBottom <= placement.minutesTop, "the Minutes field follows the placement controls in the same field grid");
      const card = await readAmountCard(browser);
      assert.equal(card.rate, "", "the rate box starts empty");
      assert.equal(card.rule, "Nearest half hour", "the retainer's rounding rule is named");
      assert.equal(card.minutes, "30 min", "the entered minutes are shown");
      assert.equal(card.hours, "0.5 h", "thirty minutes at half-hour rounding is half an hour");
      assert.equal(card.multiplier, "0.5 h × $200.00", "the calculation region shows the inherited price");
      assert.equal(card.amount, "$100.00", "thirty minutes at $200.00 is $100.00");
      assert.equal(card.sourceVisible, true, "the source inset is visible");
      assert.equal(card.source, "Engagement rate · $200.00 per hour Annual Advisory Retainer", "the inset identifies the engagement and its price");
      const helpOf = async (): Promise<string> =>
        await form.locator('[data-rate-input]').evaluate((input) => {
          const tokens = (input.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((token) => token !== "");
          const texts = tokens.map((token) => {
            const root = input.ownerDocument;
            const node = root.getElementById(token);
            const visible = node !== null && node.getClientRects().length > 0 && !node.hidden;
            return visible ? (node as HTMLElement).innerText.replace(/\s+/g, " ").trim() : "";
          });
          return texts.filter((text) => text !== "").join(" ");
        });
      const initialHelp = await helpOf();
      assert.match(initialHelp, /Leave blank to use this rate: Engagement rate · \$200\.00 per hour from Annual Advisory Retainer\./u, "the help explains blank inheritance and names the applicable reference after initialization");
      assert.ok(initialHelp.includes("Enter 0 for $0.00."), "the help explains an explicit zero after initialization");
      assert.ok(
        initialHelp.includes("A rate you enter applies only to this entry and leaves the engagement and client rates unchanged."),
        "the visible associated help explains the entry-only effect before an override is typed",
      );
      const helpBelowInset = await form.locator('[data-rate-help]').evaluate((node) => {
        const inset = node.ownerDocument.querySelector("[data-rate-source-inset]");
        if (inset === null) return false;
        const insetRect = inset.getBoundingClientRect();
        const helpRect = node.getBoundingClientRect();
        return helpRect.top >= insetRect.bottom - 1 && node.getClientRects().length > 0;
      });
      assert.equal(helpBelowInset, true, "the help sits visibly below the source inset");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal((await readAmountCard(browser)).amount, "$40.00", "the typed override prices the half hour");
      assert.equal(await form.locator("[data-rate-help]").getAttribute("data-state"), "override", "the help follows the override state");
      const overrideHelp = await helpOf();
      assert.match(overrideHelp, /\$80\.00 per hour is an entry-only override/u, "the override help names the entry-only override");
      assert.match(overrideHelp, /the engagement and client rates stay unchanged\. The applicable rate is Engagement rate · \$200\.00 per hour from Annual Advisory Retainer/u, "the override help explains that both parent rates stay unchanged and names the applicable reference");
      assert.match(overrideHelp, /Leaving the field blank uses this rate/u, "the override help says which price applies when cleared");
      assert.equal(card.sourceVisible, true, "the source inset remains visible while an override is typed");
      await form.locator("[data-rate-input]").fill("");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await form.locator("[data-rate-help]").getAttribute("data-state"), "inherit", "clearing returns the help to inheritance guidance");
      const clearedHelp = await helpOf();
      assert.match(clearedHelp, /Leave blank to use this rate: Engagement rate · \$200\.00 per hour from Annual Advisory Retainer\./u, "the cleared help explains blank inheritance and the applicable reference");
      assert.ok(clearedHelp.includes("Enter 0 for $0.00."), "the cleared help explains an explicit zero");
      assert.equal((await readAmountCard(browser)).amount, "$100.00", "clearing restores the inherited $100.00");
    });
  });

  it("D1: the fresh form guides an engagement choice, names the applicable rate, offers Reset on an override and saves inherited", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    const saved = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the initial rate field is empty");
      assert.equal(await form.locator("[data-rate-reset]").isVisible(), false, "Reset is absent on an empty field");
      const freshHelp = (await form.locator("[data-rate-help]").innerText()).replace(/\s+/g, " ").trim();
      assert.ok(freshHelp.includes("Choose an engagement to see its applicable rate."), "the fresh form guides the engagement choice");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-field="minutes"]').fill("50");
      await form.locator('[data-field="kind"]').selectOption("prep");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the override field stays empty");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate \u00b7 $100.00 per hour", "the Spring engagement rate is named");
      assert.equal(await form.locator("[data-preview-hours]").first().innerText(), "0.75 h", "fifty minutes rounds to 0.75 h");
      assert.equal(await form.locator("[data-preview-amount]").first().innerText(), "$75.00", "0.75 h at $100.00 is $75.00");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await form.locator("[data-preview-amount]").first().innerText(), "$60.00", "the entry-only override prices the entry");
      const overrideHelp = (await form.locator("[data-rate-help]").innerText()).replace(/\s+/g, " ").trim();
      assert.ok(overrideHelp.includes("$80.00 per hour is an entry-only override"), "the override is identified as entry-only");
      assert.ok(overrideHelp.includes("the engagement and client rates stay unchanged"), "the help explains that the engagement price stays unchanged");
      const reset = form.locator("[data-rate-reset]");
      assert.equal(await reset.isVisible(), true, "Reset is offered beside an override");
      assert.match(await reset.getAttribute("aria-label") ?? "", /\$100\.00/u, "Reset names the amount it restores");
      await form.locator('[data-field="description"]').fill("Prepare the workshop agenda");
      await reset.click();
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "Reset clears the override");
      assert.equal(await form.locator("[data-preview-amount]").first().innerText(), "$75.00", "Reset restores the inherited total");
      assert.equal(await form.locator('[data-field="description"]').inputValue(), "Prepare the workshop agenda", "Reset leaves the work details intact");
      return await serializeEditor(browser, "confirm");
    });
    assert.equal(saved.controls.rate, "", "the restored form submits an empty rate");
    assert.deepEqual(saved.controls, {
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "",
      date: "2026-12-18",
      minutes: "50",
      kind: "prep",
      type: "billable",
      description: "Prepare the workshop agenda",
      rate: "",
      action: "confirm",
    }, "the submitted controls carry the details and the inherited empty rate");
    const reply = await send(base, { method: "POST", path: saved.action, form: saved.controls });
    assert.equal(reply.status, 303, "the inherited entry saves");
    assert.equal(reply.headers.location, "/time", "the entry redirects to the ledger");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "one entry is stored");
    const entry = entries[0]!;
    assert.equal(entry.rate, 100, "the stored rate is the engagement's inherited 100, not a typed override");
    assert.equal(
      (entry as unknown as Record<string, unknown>)["rateInherited"],
      true,
      "the entry is projected as inherited rather than given an own rate",
    );
    assert.equal(entry.amount, 75, "the stored amount is 75");
  });

  it("D2: a scriptless unpriced pair refuses the empty engagement, keeps its details and saves an explicit $80 draft", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "Birch Studio" });
        await seeded.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "none" });
      },
    });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const details: Record<string, string> = {
      clientId: "client-1",
      engagementId: "",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      action: "draft",
    };
    const refused = await send(base, { method: "POST", path: "/new/time-entry", form: details });
    assert.equal(refused.status, 400, "an empty engagement for a client with one engagement is refused");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(namedControl(page, scope, "engagementId").reason, "Choose an engagement for this client.", "the explicit-engagement message is associated with Engagement");
    assert.equal(namedControl(page, scope, "description").value, "Planning", "the entered details are retained");
    assert.equal(namedControl(page, scope, "minutes").value, "30", "the entered minutes are retained");
    assert.equal(namedControl(page, scope, "rate").value, "", "the rate stays empty");
    assert.equal(ledger().length, 0, "the refusal writes nothing");
    const retried = await send(base, { method: "POST", path: "/new/time-entry", form: details });
    assert.equal(retried.status, 400, "an unchanged retry is refused again");
    assert.equal(ledger().length, 0, "the unchanged retry keeps the ledger empty");
    await withDetachedPage({ width: 390, theme: "light" }, async (browser) => {
      await openScriptless(refused.body, browser);
      assert.equal(await browser.locator("[data-rate-input]").first().inputValue(), "", "the scriptless rate box starts empty");
      assert.equal(await browser.locator('[data-rate-reset]').first().isVisible(), false, "a scriptless form offers no Reset");
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-1");
      const unpricedCard = await readScriptlessCard(browser);
      assert.equal(unpricedCard.source, "No rate set Survey", "the unpriced pair names its source");
      const helpText = (await browser.locator("[data-rate-help]").first().innerText()).replace(/\s+/g, " ").trim();
      assert.ok(helpText.includes("Leaving the rate blank keeps this entry unpriced."), "the scriptless help explains the effect of a blank rate");
      await browser.locator("[data-rate-input]").first().fill("80");
      await browser.locator("[data-rate-input]").first().dispatchEvent("input");
      assert.equal((await readScriptlessCard(browser)).rate, "80", "the typed override stays literal without a script");
      const submitted = await serializeEditor(browser, "draft");
      assert.equal(submitted.controls.rate, "80", "the browser submits the chosen override");
      const saved = await send(base, { method: "POST", path: submitted.action, form: submitted.controls });
      assert.equal(saved.status, 303, "the explicit override saves");
      assert.equal(saved.headers.location, "/time", "the draft redirects to the ledger");
      const entries = ledger();
      assert.equal(entries.length, 1, "one draft is stored");
      assert.equal(entries[0]!.engagementId, "engagement-1");
      assert.equal(entries[0]!.state, "draft");
      assert.equal(entries[0]!.rate, 80, "the draft carries the explicit rate");
      assert.equal(entries[0]!.amount, 40, "thirty minutes at $80.00 is $40.00");
      const snapshot = store.snapshot();
      assert.equal(snapshot.clients[0]!.hourlyRate ?? null, null, "the client price stays unchanged");
      assert.equal(snapshot.engagements[0]!.hourlyRate ?? null, null, "the engagement price stays unchanged");
    });
  });

  it("D2: one ASCII space is a typed rate, not inheritance, through refusal and recovery", async () => {
    const { store, base } = await startApp({ seed: seedPricingSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    assert.equal(ledger().length, 0, "the ledger starts empty");
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    const details = {
      "clientId": "client-1",
      "engagementId": "engagement-2",
      "date": "2026-12-18",
      "minutes": "30",
      "kind": "research",
      "type": "billable",
      "description": "Planning",
    };
    const submitted = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-field="minutes"]').fill("30");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate box starts empty");
      assert.equal((await readAmountCard(browser)).amount, "$50.00", "an empty rate inherits Spring's $100.00 for thirty minutes");
      await form.locator("[data-rate-input]").fill(" ");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      let card = await readAmountCard(browser);
      assert.equal(await form.locator("[data-rate-input]").inputValue(), " ", "one ASCII space stays literally in the control");
      assert.equal(card.hours, "0.50 h", "the valid duration keeps its rounded hours");
      assert.equal(card.multiplier, "—", "a space is not an inherited price, so no multiplier is shown");
      assert.equal(card.amount, "—", "a space is not an inherited price, so no amount is shown");
      await form.locator("[data-rate-input]").fill("  ");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "  ", "repeated ASCII spaces are retained literally");
      card = await readAmountCard(browser);
      assert.equal(card.multiplier, "—", "repeated spaces likewise withhold the multiplier");
      assert.equal(card.amount, "—", "repeated spaces likewise withhold the amount");
      await form.locator("[data-rate-input]").fill("  ");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(card.minutes, "30 min", "the entered duration stays shown");
      assert.equal(card.minutes, "30 min", "the entered minutes stay shown across repeated spaces");
      await form.locator('[data-field="date"]').fill("2026-12-18");
      await form.locator('[data-field="kind"]').selectOption("research");
      await form.locator('[data-field="description"]').fill("Planning");
      for (const [name, value] of Object.entries(details)) {
        if (name === "date" || name === "kind" || name === "description") continue;
        await form.locator(`[name="${name}"]`).evaluate((element, next) => {
          (element as HTMLInputElement).value = next;
        }, value);
      }
      await form.locator("[data-rate-input]").fill("0");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal((await readAmountCard(browser)).amount, "$0.00", "an explicit zero is a monetary zero");
      await form.locator("[data-rate-input]").fill("");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal((await readAmountCard(browser)).amount, "$50.00", "clearing the rate restores the inherited price");
      await form.locator("[data-rate-input]").fill(" ");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      return await serializeEditor(browser, "confirm");
    });
    assert.equal(submitted.controls.rate, " ", "the browser submits the literal space");
    assert.deepEqual(submitted.controls, {
      clientId: "client-1",
      engagementId: "engagement-2",
      projectId: "",
      date: "2026-12-18",
      minutes: "30",
      kind: "research",
      type: "billable",
      description: "Planning",
      rate: " ",
      action: "confirm",
    }, "the submitted controls carry the entered details and the space");
    const refused = await send(base, { method: "POST", path: submitted.action, form: submitted.controls });
    assert.equal(refused.status, 400, "a space alone is not a dollar amount");
    assert.equal(ledger().length, 0, "the refused submission leaves the ledger empty");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    const rate = namedControl(page, scope, "rate");
    assert.equal(rate.value, " ", "the refused space stays in Hourly rate");
    assert.equal(rate.invalid, true, "Hourly rate is marked invalid");
    assert.ok(
      rate.reason.includes("rate must be a nonnegative dollar amount with at most two decimal places."),
      "the exact rate error is associated with Hourly rate through its aria-describedby target",
    );
    assert.ok(rate.reason.includes("Engagement rate · $100.00 per hour"), "the described source names the inherited price");
    assert.ok(rate.reason.includes("Spring"), "the described source names the price owner");
    assert.match(rate.reason, /Leave blank to use this rate: Engagement rate · \$100\.00 per hour from Spring/u, "the described help explains blank inheritance and the applicable reference");
    assert.ok(rate.reason.includes("rate must be a nonnegative dollar amount with at most two decimal places."), "the rate error stays associated with the invalid space");
    assert.ok(
      rate.reason.includes("A rate you enter applies only to this entry and leaves the engagement and client rates unchanged."),
      "the associated help for the refused priced entry explains the entry-only scope of a valid override",
    );
    assert.ok(rate.reason.includes("Enter 0 for $0.00."), "the described help explains an explicit zero");
    assert.equal(namedControl(page, scope, "minutes").value, "30", "the entered minutes stay");
    assert.equal(namedControl(page, scope, "description").value, "Planning", "the entered description stays");
    assert.equal(placementChoice(page, scope, "engagement").value, "engagement-2", "the chosen engagement stays");
    assert.equal(namedControl(page, scope, "date").value, "2026-12-18", "the entered date stays");
    const chosenOf = (name: string): string => {
      const select = page.descendants(scope).find((element) => attrOf(element, "name") === name);
      assert.ok(select !== undefined, `the editor shows a ${name} selector`);
      const chosen = page.descendants(select).find((option) => option.attrs.some((entry) => entry.name === "selected"));
      return attrOf(chosen, "value");
    };
    assert.equal(chosenOf("kind"), "research", "the entered kind stays");
    assert.equal(chosenOf("type"), "billable", "the entered type stays");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body, 400);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      assert.equal(await form.locator("[data-rate-input]").inputValue(), " ", "the refused space opens in the control");
      assert.equal(await form.locator("[data-rate-input]").getAttribute("aria-invalid"), "true", "the control opens marked invalid");
      const card = await readAmountCard(browser);
      assert.equal(card.hours, "0.50 h", "the valid duration is still shown");
      assert.equal(card.amount, "—", "the refused value prices nothing");
      await form.locator("[data-rate-input]").fill("");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "clearing the refused value empties the box");
      assert.equal((await readAmountCard(browser)).amount, "$50.00", "clearing recovers the inherited $50.00 preview");
    });
  });

  it("D3: one placement change writes the polite source title and owner once and the calculation region only where it changes", async () => {
    const { base } = await startApp({ seed: seedPricingSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-field="minutes"]').fill("30");
      assert.equal((await readAmountCard(browser)).amount, "$100.00", "thirty minutes at Annual's $200.00 is $100.00");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $200.00 per hour");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Annual");
      await browser.evaluate(() => {
        const source = document.querySelector("[data-rate-live]");
        const title = document.querySelector("[data-rate-live-title]");
        const owner = document.querySelector("[data-rate-live-owner]");
        const region = document.querySelector("[data-preview-row]");
        const multiplier = document.querySelector("[data-preview-multiplier]");
        const amount = document.querySelector("[data-preview-amount]");
        if (source === null || title === null || owner === null || region === null || multiplier === null || amount === null) {
          throw new Error("the two polite regions are present after initialization");
        }
        const counts = {
          title: 0,
          owner: 0,
          multiplier: 0,
          amount: 0,
          amountState: 0,
          region: 0,
        };
        const watcher = (target: Node, counter: keyof typeof counts) =>
          new MutationObserver((records) => {
            for (const record of records) {
              void target;
              void record;
              counts[counter] += 1;
            }
          });
        const writers = [
          watcher(title, "title"),
          watcher(owner, "owner"),
          watcher(multiplier, "multiplier"),
          watcher(amount, "amount"),
        ];
        const attributeWatcher = new MutationObserver((records) => {
          for (const record of records) {
            if (record.attributeName === "data-state") counts.amountState += 1;
          }
        });
        const regionWatcher = new MutationObserver((records) => {
          counts.region += records.length;
        });
        const all = [...writers, attributeWatcher, regionWatcher];
        const options: MutationObserverInit = { childList: true, characterData: true, attributes: true, subtree: true };
        all.forEach((observer, index) => {
          if (index === 0) observer.observe(title, options);
          if (index === 1) observer.observe(owner, options);
          if (index === 2) observer.observe(multiplier, options);
          if (index === 3) observer.observe(amount, options);
          if (index === 4) observer.observe(amount, { attributes: true, attributeFilter: ["data-state"] });
          if (index === 5) observer.observe(region, { childList: true, characterData: true, subtree: true, attributes: true });
        });
        // Repeated identical assignments on the live score: the script must leave unchanged text alone.
        (window as unknown as { __rateWatch?: unknown }).__rateWatch = { counts, all };
      });
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the polite source title names Spring's price");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Spring", "the polite source owner names Spring");
      const card = await readAmountCard(browser);
      assert.equal(card.minutes, "30 min", "the duration is unchanged");
      assert.equal(card.hours, "0.50 h", "the Spring rule rounds to two decimals");
      assert.equal(card.multiplier, "0.50 h × $100.00", "the calculation region shows the new multiplier");
      assert.equal(card.amount, "$50.00", "the calculation region shows the new total");
      await browser.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
      const first = await browser.evaluate(() => {
        const watch = (window as unknown as { __rateWatch: { counts: Record<string, number> } }).__rateWatch;
        return JSON.parse(JSON.stringify(watch.counts)) as Record<string, number>;
      });
      assert.equal(first.title, 1, "the source title is written exactly once for the new engagement");
      assert.equal(first.owner, 1, "the source owner is written exactly once for the new engagement");
      assert.ok(first.multiplier >= 1, "the changed multiplier is written");
      assert.ok(first.amount >= 1, "the changed total is written");
      assert.ok(first.region >= 1, "the polite calculation region records the change");
      assert.ok(first.amountState <= 1, "the amount state attribute is written at most once");
      await browser.evaluate(() => {
        const watch = (window as unknown as { __rateWatch: { counts: Record<string, number> } }).__rateWatch;
        for (const key of Object.keys(watch.counts)) watch.counts[key] = 0;
      });
      await form.locator('[data-field="description"]').fill("Planning");
      await form.locator('[data-field="description"]').blur();
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await browser.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
      const later = await browser.evaluate(() => {
        const watch = (window as unknown as { __rateWatch: { counts: Record<string, number> } }).__rateWatch;
        return JSON.parse(JSON.stringify(watch.counts)) as Record<string, number>;
      });
      assert.equal(later.title, 0, "typing and blurring the description writes no source title");
      assert.equal(later.owner, 0, "typing and blurring the description writes no source owner");
      assert.equal(later.multiplier, 0, "an unchanged multiplier is never rewritten");
      assert.equal(later.amount, 0, "an unchanged total is never rewritten");
      assert.equal(later.amountState, 0, "an unchanged amount state attribute is left alone");
      assert.equal(later.region, 0, "the polite calculation region records zero further writes");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await browser.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
      const override = await browser.evaluate(() => {
        const watch = (window as unknown as { __rateWatch: { counts: Record<string, number> } }).__rateWatch;
        return JSON.parse(JSON.stringify(watch.counts)) as Record<string, number>;
      });
      assert.equal(override.title, 0, "a typed override keeps the same reference title");
      assert.equal(override.owner, 0, "a typed override keeps the same owner");
      assert.ok(override.amount >= 1, "the total follows the typed override");
      assert.equal((await readAmountCard(browser)).multiplier, "0.50 h × $80.00", "the multiplier follows the typed override");
    });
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
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $200.00 per hour");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Annual");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "changing engagement leaves the box empty");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the source names the new engagement");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Spring", "the owner names the new engagement");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$50.00", "the preview follows the new inherited price");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "80", "the typed rate stays in the box");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $200.00 per hour", "the source identifies Annual's reference price while an override is typed");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Annual", "the owner still names Annual while an override is typed");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$40.00", "the override prices the entry across the change");
      await form.locator("[data-placement-select=\"engagement\"]").selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "80", "the typed rate is still kept");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the source identifies Spring's reference price");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Spring", "the owner still names Spring while an override is typed");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$40.00", "the override still prices the entry");
      assert.equal(await browser.locator("[data-preview-multiplier]").first().innerText(), "0.50 h × $80.00");
    });
  });


  it("D1: a client-priced pair names the client rate and an engagement-priced pair names its own", async () => {
    const { base } = await startApp({ seed: seedBirchSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-field="minutes"]').fill("60");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate box stays empty");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Client rate · $120.00 per hour");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Birch Studio");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$120.00");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "switching engagement leaves the box empty");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Engagement rate · $80.00 per hour");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Build");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$80.00");
      await form.locator("[data-rate-input]").fill("65");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "65", "the typed override is kept");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Client rate · $120.00 per hour", "the client fallback is named while an override is typed");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$65.00", "the override prices the entry");
      assert.equal(await browser.locator("[data-preview-multiplier]").first().innerText(), "1.00 h × $65.00");
    });
  });

  it("D2: a refused zero-minute zero-rate entry keeps the client fallback, and its corrected save inherits 120", async () => {
    const { store, base, directory } = await startApp({ seed: seedBirchSite });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "0",
        rate: "0",
        kind: "research",
        type: "billable",
        description: "Survey",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "zero minutes is refused");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(namedControl(page, scope, "minutes").reason, "minutes must be a whole number of at least 1.");
    assert.equal(namedControl(page, scope, "rate").value, "0", "the submitted zero rate text stays as submitted");
    assert.match(refused.body, /Client rate · \$120\.00 per hour/u, "the refusal names the client fallback");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body, 400);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "0", "the refused zero rate stays in the box");
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Client rate · $120.00 per hour");
      await form.locator('[data-field="minutes"]').fill("60");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$0.00", "a typed zero prices the entry at zero");
      await form.locator("[data-rate-input]").fill("");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$120.00", "clearing the box resumes the client fallback");
      const saved = await send(base, {
        method: "POST",
        path: "/new/time-entry",
        form: {
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: "60",
          rate: "",
          kind: "research",
          type: "billable",
          description: "Survey",
          action: "confirm",
        },
      });
      assert.equal(saved.status, 303);
      const entry = (store.snapshot().timeEntries ?? [])[0]!;
      assert.equal(entry.amount, 120, "the server prices the inherited client rate");
      const durable = JSON.parse(readFileSync(join(directory, "workspace.json"), "utf8")) as {
        timeEntries: Record<string, unknown>[];
      };
      assert.equal(durable.timeEntries[0]!.inheritedRate, 120, "the durable record stores the inherited client price");
      assert.equal("rate" in durable.timeEntries[0]!, false, "an inherited save carries no own rate");
    });
  });

  it("D1: an unpriced, incompatible or duplicate-named option shows an honest source", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seedBirchSite(seeded);
        await seeded.createClient({ name: "Same Name", hourlyRate: 150 });
        await seeded.createClient({ name: "Same Name", hourlyRate: 160 });
        await seeded.createEngagement({ clientId: "client-2", name: "Same Name", roundingRule: "none" });
        const unpricedClient = await seeded.createClient({ name: "Unpriced <b> Co" });
        await seeded.createEngagement({ clientId: unpricedClient.id, name: "Empty", roundingRule: "none" });
      },
    });
    const snapshot = store.snapshot();
    const unpriced = snapshot.engagements.find((e) => e.name === "Empty")!;
    const escaped = snapshot.clients.find((c) => c.name.startsWith("Unpriced"))!;
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: escaped.id,
        engagementId: unpriced.id,
        date: "2026-12-18",
        minutes: "0",
        rate: "",
        kind: "research",
        type: "billable",
        description: "Survey",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "zero minutes is refused");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(namedControl(page, scope, "minutes").reason, "minutes must be a whole number of at least 1.");
    assert.match(refused.body, /No rate set/u, "an unpriced pair states no rate rather than a stale amount");
    assert.equal(refused.body.includes("Unpriced <b> Co"), false, "the escaped owner name is not raw markup");
    const fresh = await send(base, { path: "/new/time-entry" });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="client"]').selectOption(snapshot.clients.find((c) => c.hourlyRate === 150)!.id);
      const sameEngagement = snapshot.engagements.find((e) => e.name === "Same Name" && e.clientId === "client-2")!;
      await form.locator('[data-placement-select="engagement"]').selectOption(sameEngagement.id);
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Client rate · $150.00 per hour", "an engagement without its own rate inherits the client's");
      assert.match(await form.locator("[data-rate-live-owner]").innerText(), /^Same Name \(Client #\d+\)$/u, "a duplicate owner name is numbered");
      await form.locator('[data-placement-select="client"]').selectOption(escaped.id);
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "Choose an engagement for this client.", "an unselected engagement prompts once the client changes");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "");
      await form.locator('[data-placement-select="engagement"]').selectOption(unpriced.id);
      assert.equal(await form.locator("[data-rate-live-title]").innerText(), "No rate set");
      assert.equal(await form.locator("[data-rate-live-owner]").innerText(), "Empty", "the unpriced engagement is named as the owner of no rate");
    });
  });

  it("keeps the neutral scriptless total after clearing a submitted override and prompts without a client", async () => {
    const { base } = await startApp({ seed: seedPricingSite });
    const submitted = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "0",
        rate: "80",
        kind: "research",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(submitted.status, 400, "zero minutes is refused");
    const inherited = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "0",
        kind: "research",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(inherited.status, 400, "zero minutes is refused with an empty rate too");
    const clientless = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        date: "2026-12-18",
        minutes: "30",
        kind: "research",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(clientless.status, 400, "a missing placement is refused");
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);

    await withScriptlessPage(async (browser) => {
      const read = async (body: string) => {
        await browser.setContent(body.replace("</head>", `<style>${UI_STYLE}</style></head>`));
        const live = browser.locator("[data-preview-row]").first();
        const neutral = browser.locator("[data-amount-neutral]").first();
        return {
          liveVisible: await live.count() > 0 && await live.isVisible(),
          neutralVisible: await neutral.isVisible(),
          source: (await browser.locator("[data-rate-source]").first().innerText()).replace(/\s+/g, " ").trim(),
          rate: await browser.locator("[data-rate-input]").first().inputValue(),
        };
      };

      const freshState = await read(fresh.body);
      assert.equal(freshState.liveVisible, true, "an originally empty rate keeps the scriptless inherited total");
      assert.equal(freshState.neutralVisible, false, "the neutral row is hidden while the inherited total is trustworthy");

      const overridden = await read(submitted.body);
      assert.equal(overridden.rate, "80", "the submitted override text is shown");
      assert.equal(overridden.liveVisible, false, "a submitted override withholds the inherited total");
      assert.equal(overridden.neutralVisible, true, "the neutral row stands in for the stale total");
      assert.equal(await browser.locator("[data-rate-input]").first().inputValue(), "80");
      await browser.locator("[data-rate-input]").first().fill("");
      assert.equal(
        await browser.locator("[data-preview-row]").first().isVisible(),
        false,
        "clearing a submitted override scriptlessly must not expose the own-rate total as inherited",
      );
      assert.equal(await browser.locator("[data-amount-neutral]").first().isVisible(), true, "the neutral readout stays after clearing");

      const inheritedState = await read(inherited.body);
      assert.equal(inheritedState.liveVisible, true, "an empty submitted rate keeps the inherited total");
      assert.equal(inheritedState.neutralVisible, false);

      const noClient = await read(clientless.body);
      assert.match(noClient.source, /Choose an engagement to see its rate\./u, "a scriptless form with no client shows the placement prompt");
      assert.equal(noClient.source.includes("per hour"), false, "no inherited source is exposed without a client");
    });
  });

  it("D2/D3: a scriptless correction keeps the last submitted calculation and an unpriced pair shows its own row", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seedPricingSite(seeded);
        await seeded.createEngagement({ clientId: "client-1", name: "Empty", roundingRule: "none" });
      },
    });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");

    // A fresh scriptless form keeps its placement prompt and lacks the historical label.
    const freshState = await withScriptlessPage(async (page) => {
      await openScriptless(fresh.body, page);
      await page.locator('[data-placement-select="client"]').first().selectOption("client-1");
      await page.locator('[data-placement-select="engagement"]').first().selectOption("engagement-3");
      const card = await readScriptlessCard(page);
      return { card };
    });
    assert.equal(freshState.card.submittedVisible, false, "a fresh scriptless form carries no historical label");
    assert.equal(freshState.card.sourceVisible, true, "the unpriced engagement's own source is visible without a script");
    assert.equal(freshState.card.source, "No rate set Empty", "the source inset names No rate set and the engagement");

    // D2: Spring at $100 with an $80 override and a cleared Date.
    const spring = {
      clientId: "client-1",
      engagementId: "engagement-2",
      date: "",
      minutes: "30",
      rate: "80",
      kind: "research",
      type: "billable",
      description: "Planning",
      action: "confirm",
    };
    const springRefused = await send(base, { method: "POST", path: "/new/time-entry", form: spring });
    assert.equal(springRefused.status, 400, "a cleared Date is refused");
    assert.equal(ledger().length, 0, "the refusal writes nothing");
    const springPage = new Page(springRefused.body);
    assert.equal(
      namedControl(springPage, editorScope(springPage, "manual"), "date").reason,
      "Choose a date.",
      "the Date error is associated with its control",
    );
    assert.equal(namedControl(springPage, editorScope(springPage, "manual"), "rate").value, "80", "the typed override survives");

    const springState = await withScriptlessPage(async (page) => {
      await openScriptless(springRefused.body, page);
      const card = await readScriptlessCard(page);
      const controls = await serializeEditor(page, "confirm");
      return { card, controls };
    });
    assert.equal(springState.card.rate, "80", "the typed override is shown");
    assert.equal(springState.card.liveVisible, true, "a valid submitted override shows its calculated row");
    assert.equal(springState.card.neutralVisible, false, "the neutral row stays hidden beside the calculated row");
    assert.equal(springState.card.submittedVisible, true, "the historical grouping is shown for a refusal");
    assert.equal(
      springState.card.submittedText.startsWith("Last submitted calculation"),
      true,
      "the grouping is titled Last submitted calculation",
    );
    assert.match(springState.card.submittedText, /Changes are calculated when you submit\./u, "the explanation is shown");
    assert.equal(springState.card.submittedMinutes, "30 min", "the submitted minutes are labeled");
    assert.equal(springState.card.submittedHours, "0.50 h", "the submitted rounded hours are labeled");
    assert.equal(springState.card.submittedRule, "Exact minutes", "the submitted rounding rule is labeled");
    assert.equal(springState.card.submittedMultiplier, "0.50 h × $80.00", "the submitted multiplier is labeled");
    assert.equal(springState.card.submittedAmount, "$40.00", "the submitted total is labeled");
    assert.equal(springState.card.multiplier, "0.50 h × $80.00", "the calculated row shows the submitted multiplier");
    assert.equal(springState.card.amount, "$40.00", "the calculated row shows the submitted total");
    assert.deepEqual(springState.controls.controls, {
      clientId: "client-1",
      engagementId: "engagement-2",
      projectId: "",
      date: "",
      minutes: "30",
      rate: "80",
      kind: "research",
      type: "billable",
      description: "Planning",
      action: "confirm",
    }, "the browser's own controls are resubmitted unchanged");

    // Changing a nonempty override keeps the submitted figures.
    const changed = await withScriptlessPage(async (page) => {
      await openScriptless(springRefused.body, page);
      await page.locator("[data-rate-input]").first().fill("90");
      return await readScriptlessCard(page);
    });
    assert.equal(changed.liveVisible, true, "a changed nonempty override keeps the calculated row");
    assert.equal(changed.submittedVisible, true, "a changed nonempty override keeps the historical label visible");
    assert.equal(changed.submittedAmount, "$40.00", "the labeled figures stay the submitted ones");
    assert.equal(changed.amount, "$40.00", "without JavaScript the row keeps the submitted result until resubmission");

    // Clearing the override withdraws the amount immediately and keeps the neutral row.
    const cleared = await withScriptlessPage(async (page) => {
      await openScriptless(springRefused.body, page);
      await page.locator("[data-rate-input]").first().fill("");
      return await readScriptlessCard(page);
    });
    assert.equal(cleared.liveVisible, false, "clearing the override withdraws the calculated row");
    assert.equal(cleared.neutralVisible, true, "the neutral row stands in for the withdrawn total");
    assert.equal(cleared.neutralText, "Check entry details —", "the neutral row reads its own wording");
    assert.equal(cleared.submittedVisible, true, "the historical grouping stays visible");
    assert.equal(cleared.sourceVisible, true, "the current source stays visible");
    assert.equal(cleared.source, "Engagement rate · $100.00 per hour Spring", "the source names the current engagement price");

    // Changing the placement withdraws the submitted amount.
    const moved = await withScriptlessPage(async (page) => {
      await openScriptless(springRefused.body, page);
      await page.locator('[data-placement-select="engagement"]').first().selectOption("engagement-1");
      return await readScriptlessCard(page);
    });
    assert.equal(moved.liveVisible, false, "changing the priced placement withdraws the submitted amount");
    assert.equal(moved.neutralVisible, true, "the neutral row stands in after a placement change");

    // Typing over an inherited rate withdraws its amount.
    const inheritedOnly = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-2",
        date: "",
        minutes: "30",
        rate: "",
        kind: "research",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(inheritedOnly.status, 400, "the Date refusal is kept with an empty rate");
    const inheritedState = await withScriptlessPage(async (page) => {
      await openScriptless(inheritedOnly.body, page);
      const initial = await readScriptlessCard(page);
      await page.locator("[data-rate-input]").first().fill("70");
      return { initial, typed: await readScriptlessCard(page) };
    });
    assert.equal(inheritedState.initial.liveVisible, true, "an empty rate keeps its inherited preview");
    assert.equal(inheritedState.initial.amount, "$50.00", "the inherited preview prices the half hour");
    assert.equal(inheritedState.initial.submittedVisible, true, "the historical label is still shown for the refusal");
    assert.equal(inheritedState.typed.liveVisible, false, "typing over an inherited rate withdraws the previous amount");
    assert.equal(inheritedState.typed.neutralVisible, true, "the neutral row stands in once an inherited rate is typed over");
    assert.equal(inheritedState.typed.submittedAmount, "$50.00", "the labeled figure stays the submitted inherited result");

    // D2: clearing the rate, selecting Empty and resubmitting with Date still empty.
    const resubmitted = await withScriptlessPage(async (page) => {
      await openScriptless(springRefused.body, page);
      await page.locator("[data-rate-input]").first().fill("");
      await page.locator('[data-placement-select="engagement"]').first().selectOption("engagement-3");
      return await serializeEditor(page, "confirm");
    });
    assert.equal(resubmitted.controls.rate, "", "the cleared rate is submitted as empty");
    assert.equal(resubmitted.controls.engagementId, "engagement-3", "Empty is the selected engagement");
    assert.equal(resubmitted.controls.date, "", "the Date is still empty");
    const unpriced = await send(base, { method: "POST", path: resubmitted.action, form: resubmitted.controls });
    assert.equal(unpriced.status, 400, "the Date refusal repeats for the unpriced pair");
    assert.equal(ledger().length, 0, "no refused attempt writes an entry");
    const unpricedPage = new Page(unpriced.body);
    const unpricedScope = editorScope(unpricedPage, "manual");
    assert.equal(placementChoice(unpricedPage, unpricedScope, "engagement").label, "Empty", "Empty stays selected");
    assert.equal(namedControl(unpricedPage, unpricedScope, "rate").value, "", "the cleared rate stays empty");
    const unpricedState = await withScriptlessPage(async (page) => {
      await openScriptless(unpriced.body, page);
      return await readScriptlessCard(page);
    });
    assert.equal(unpricedState.sourceVisible, true, "an unpriced pair shows its own source");
    assert.equal(unpricedState.source, "No rate set Empty", "the source reads No rate set beside Empty");
    assert.equal(unpricedState.liveVisible, true, "a compatible unpriced pair shows its calculated row");
    assert.equal(unpricedState.neutralVisible, false, "the neutral row stays hidden for a valid unpriced result");
    assert.equal(unpricedState.multiplier, "No hourly rate", "the amount row reads No hourly rate");
    assert.equal(unpricedState.amount, "No rate set", "the amount row reads No rate set");
    assert.equal(unpricedState.submittedVisible, true, "the historical grouping is shown for the unpriced refusal");
    assert.equal(unpricedState.submittedAmount, "No rate set", "the labeled total reads No rate set");

    // D3: Annual at $200 with quarter-hour rounding, an $80 override and a cleared Date.
    const annual = {
      clientId: "client-1",
      engagementId: "engagement-1",
      date: "",
      minutes: "30",
      rate: "80",
      kind: "research",
      type: "billable",
      description: "Planning",
      action: "confirm",
    };
    const annualRefused = await send(base, { method: "POST", path: "/new/time-entry", form: annual });
    assert.equal(annualRefused.status, 400, "a cleared Date is refused for Annual");
    assert.equal(ledger().length, 0, "the refusal writes nothing");
    const annualPage = new Page(annualRefused.body);
    assert.equal(
      namedControl(annualPage, editorScope(annualPage, "manual"), "date").reason,
      "Choose a date.",
      "Annual's Date error is associated with its control",
    );

    const annualState = await withScriptlessPage(async (page) => {
      await openScriptless(annualRefused.body, page);
      const initial = await readScriptlessCard(page);
      await page.locator("[data-rate-input]").first().fill("");
      const cleared = await readScriptlessCard(page);
      return { initial, cleared };
    });
    assert.equal(annualState.initial.liveVisible, true, "the submitted override shows its calculated row");
    assert.equal(annualState.initial.amount, "$40.00", "the submitted override prices the half hour");
    assert.equal(annualState.initial.submittedVisible, true, "the historical grouping is shown");
    assert.equal(annualState.initial.submittedMinutes, "30 min", "the submitted minutes are labeled");
    assert.equal(annualState.initial.submittedHours, "0.5 h", "the submitted rounded hours are labeled");
    assert.equal(annualState.initial.submittedRule, "Nearest quarter hour", "the submitted rounding rule is labeled");
    assert.equal(annualState.initial.submittedMultiplier, "0.5 h × $80.00", "the submitted multiplier is labeled");
    assert.equal(annualState.initial.submittedAmount, "$40.00", "the submitted total is labeled");
    assert.equal(annualState.cleared.liveVisible, false, "clearing the override withdraws the calculated row");
    assert.equal(annualState.cleared.neutralVisible, true, "the neutral row replaces the withdrawn amount immediately");
    assert.equal(annualState.cleared.neutralText, "Check entry details —", "only the neutral wording remains in the amount row");
    assert.equal(
      annualState.cleared.source,
      "Engagement rate · $200.00 per hour Annual",
      "the Annual source stays visible beside the neutral row",
    );

    // Resubmitting the browser's own controls with Date still empty shows the inherited figures.
    const retried = await withScriptlessPage(async (page) => {
      await openScriptless(annualRefused.body, page);
      await page.locator("[data-rate-input]").first().fill("");
      return await serializeEditor(page, "confirm");
    });
    assert.equal(retried.controls.rate, "", "the cleared rate is submitted empty");
    assert.equal(retried.controls.date, "", "the Date is still empty");
    const retryRefused = await send(base, { method: "POST", path: retried.action, form: retried.controls });
    assert.equal(retryRefused.status, 400, "the Date refusal repeats with an inherited rate");
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const next = await withScriptlessPage(async (page) => {
      await openScriptless(retryRefused.body, page);
      const initial = await readScriptlessCard(page);
      await page.locator('[data-field="minutes"]').first().fill("60");
      const edited = await readScriptlessCard(page);
      await page.locator('[data-field="date"]').first().fill("2026-12-18");
      const confirming = await serializeEditor(page, "confirm");
      return { initial, edited, confirming };
    });
    assert.equal(next.initial.submittedVisible, true, "the inherited refusal shows the submitted calculation");
    assert.equal(next.initial.submittedText.startsWith("Last submitted calculation"), true, "the inherited refusal is labeled");
    assert.match(next.initial.submittedText, /Changes are calculated when you submit\./u, "the explanation is shown");
    assert.equal(next.initial.submittedMinutes, "30 min", "the inherited refusal keeps 30 min");
    assert.equal(next.initial.submittedHours, "0.5 h", "the inherited refusal keeps 0.5 h");
    assert.equal(next.initial.submittedRule, "Nearest quarter hour", "the inherited refusal names the rule");
    assert.equal(next.initial.submittedMultiplier, "0.5 h × $200.00", "the inherited refusal keeps the multiplier");
    assert.equal(next.initial.submittedAmount, "$100.00", "the inherited refusal keeps the $100.00 total");
    assert.equal(next.edited.submittedVisible, true, "editing Minutes keeps the labeled figures visible");
    assert.equal(next.edited.submittedMinutes, "30 min", "the labeled minutes stay the submitted 30 min");
    assert.equal(next.edited.submittedHours, "0.5 h", "the labeled hours stay the submitted 0.5 h");
    assert.equal(next.edited.submittedMultiplier, "0.5 h × $200.00", "the labeled multiplier stays submitted");
    assert.equal(next.edited.submittedAmount, "$100.00", "the labeled total stays submitted");
    assert.equal(next.confirming.controls.minutes, "60", "the edited minutes are submitted");
    assert.equal(next.confirming.controls.rate, "", "the empty rate is submitted");
    assert.equal(next.confirming.controls.date, "2026-12-18", "the restored Date is submitted");
    assert.equal("amount" in next.confirming.controls, false, "no calculated amount is submitted");
    assert.equal("hours" in next.confirming.controls, false, "no calculated hours are submitted");

    const saved = await send(base, { method: "POST", path: next.confirming.action, form: next.confirming.controls });
    assert.equal(saved.status, 303, "the restored Date saves the inherited entry");
    assert.equal(saved.headers.location, "/time", "the save redirects to the ledger");
    const entries = ledger();
    assert.equal(entries.length, 1, "exactly one entry is saved");
    const entry = entries[0]!;
    assert.equal(entry.engagementId, "engagement-1");
    assert.equal(entry.minutes, 60, "the edited minutes are stored");
    assert.equal(entry.rateInherited, true, "the entry inherits its price");
    assert.equal(entry.rate, 200, "the inherited price is Annual's $200");
    assert.equal(entry.amount, 200, "an hour at $200 is $200.00");
    assert.equal(entry.state, "confirmed", "the entry is confirmed");
  });

  it("D1/D2: the live card withholds estimates for newly entered excessive values while keeping the digits", async () => {
    const { base } = await startApp({ seed: seedPricingSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-field="minutes"]').fill("9007199254740991");
      assert.equal(await form.locator('[data-field="minutes"]').inputValue(), "9007199254740991", "the entered digits stay in Minutes");
      let card = await readAmountCard(browser);
      assert.equal(card.hours, "—", "an excessive newly entered duration withholds the rounded hours");
      assert.equal(card.amount, "—", "an excessive newly entered duration withholds the amount");
      await form.locator('[data-field="minutes"]').fill("60");
      assert.equal(await form.locator('[data-field="minutes"]').inputValue(), "60", "the corrected minutes stay in the field");
      await form.locator("[data-rate-input]").fill("1" + "0".repeat(307));
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "1" + "0".repeat(307), "the typed exponent digits stay in Hourly rate");
      const withheld = await browser.locator("[data-preview-amount]").first().innerText();
      assert.equal(withheld, "—", "an excessive newly entered rate withholds the amount");
    });

    // D3: two separate historical exact-minute entries keep their saved precision
    // in their actual saved editors: a grandfathered maximum-minute duration and
    // a grandfathered exponent-sized explicit rate.
    const historicalDir = tempDir();
    const historicalDocument = {
      schemaVersion: 7,
      clients: [
        { id: "client-1", name: "Northwind", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Spring", objectives: "", status: "active", hourlyRate: 80, roundingRule: "none" },
      ],
      projects: [{ id: "project-1", engagementId: "engagement-1", name: "Website", objectives: "", status: "planned" }],
      tasks: [],
      items: [],
      meetings: [],
      transcripts: [],
      activity: [],
      nextActivityId: 1,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "", lowest_hourly_rate: 50, highest_hourly_rate: 150 },
      timeEntries: [
        {
          id: "time-1", date: "2026-12-18", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1",
          minutes: 9007199254740991, kind: "prep", type: "billable", rate: 80, roundingRule: "none",
          description: "Historical minutes", invoiceNumber: "", state: "confirmed", source: "manual",
        },
        {
          id: "time-2", date: "2026-12-18", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1",
          minutes: 60, kind: "prep", type: "billable", rate: 1e307, roundingRule: "none",
          description: "Historical rate", invoiceNumber: "", state: "confirmed", source: "manual",
        },
      ],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 3 },
    };
    writeFileSync(join(historicalDir, "workspace.json"), JSON.stringify(historicalDocument), "utf8");
    const historical = await startApp({ directory: historicalDir });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, historical.base, "/time/time-1");
      const first = browser.locator('form[data-time-editor][data-mode="review"]');
      assert.equal(await first.locator('[data-field="minutes"]').inputValue(), "9007199254740991", "the saved minutes stay literal on opening");
      assert.equal(await first.locator('[data-preview-hours]').innerText(), "150119987579016.52 h", "the historical exact-minute entry keeps its exact hours");
      await openLive(browser, historical.base, "/time/time-2");
      const second = browser.locator('form[data-time-editor][data-mode="review"]');
      assert.equal(await second.locator('[data-field="rate"]').inputValue(), "1e+307", "the saved exponent spelling stays literal on opening");
      assert.equal(await second.locator('[data-preview-hours]').innerText(), "1.00 h");
      assert.equal(await second.locator('[data-preview-amount]').innerText(), "$1e+307", "the historical explicit exponent keeps its amount");
    });
  });
});

describe("manual time-entry corrections", () => {
  /** The ledger of one store, as a serialized string, for unchanged checks. */
  function ledgerOf(store: Store): string {
    return JSON.stringify(store.snapshot().timeEntries ?? []);
  }

  /** The one placed entry a successful submission committed. */
  function onlyEntry(store: Store) {
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "exactly one entry is committed");
    return entries[0]!;
  }

  /** A submission carrying a complete placement and thirty valid minutes. */
  function complete(placement: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
    return {
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      action: "confirm",
      ...placement,
      ...extra,
    };
  }

  it("keeps a submitted placement, refuses a cleared placement and requires an explicit engagement (D1)", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    assert.equal(ledgerOf(store), "[]", "the example ledger starts empty");

    const zero = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-1", projectId: "project-1" }, { minutes: "0", rate: "80" }),
    });
    assert.equal(zero.status, 400, "zero minutes is refused");
    const zeroPage = new Page(zero.body);
    const zeroScope = editorScope(zeroPage, "manual");
    assert.equal(attrOf(zeroScope, "action"), "/new/time-entry");
    assert.equal(placementChoice(zeroPage, zeroScope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(zeroPage, zeroScope, "engagement").label, "Spring Planning Review");
    assert.equal(placementChoice(zeroPage, zeroScope, "project").label, "Website Refresh");
    assert.equal(namedControl(zeroPage, zeroScope, "rate").value, "80", "the submitted rate is retained");
    assert.equal(namedControl(zeroPage, zeroScope, "engagementId").invalid, false, "a valid placement is not marked invalid");
    assert.equal(ledgerOf(store), "[]", "the refusal writes nothing");

    const cleared = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, zero.body);
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(page);
      await form.locator('[data-placement-select="client"]').selectOption("");
      await form.locator('[data-placement-select="engagement"]').selectOption("");
      await form.locator('[data-placement-select="project"]').selectOption("");
      await form.locator('[data-field="minutes"]').fill("30");
      return { initial, serialized: await serializeEditor(page, "confirm") };
    });
    assert.deepEqual(cleared.initial.selected, { client: "client-1", engagement: "engagement-1", project: "project-1" });
    assert.equal(cleared.initial.rate, "80", "the rate override survives initialization");
    assert.equal(cleared.serialized.action, "/new/time-entry");
    assert.equal(cleared.serialized.controls.clientId, "");
    assert.equal(cleared.serialized.controls.engagementId, "");
    assert.equal(cleared.serialized.controls.projectId, "");
    assert.equal(cleared.serialized.controls.minutes, "30");

    const empty = await send(base, { method: "POST", path: cleared.serialized.action, form: cleared.serialized.controls });
    assert.equal(empty.status, 400, "a cleared placement is refused");
    assert.match(alertText(new Page(empty.body)), /Choose a client, engagement or project\./);
    assert.equal(ledgerOf(store), "[]", "the refused empty placement writes nothing");

    const retried = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, empty.body);
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(page);
      const unchanged = await serializeEditor(page, "confirm");
      await form.locator('[data-placement-select="client"]').selectOption("client-1");
      const chosen = await readEditor(page);
      const selected = await serializeEditor(page, "confirm");
      return { initial, unchanged, chosen, selected };
    });
    assert.deepEqual(retried.initial.selected, { client: "", engagement: "", project: "" });
    assert.equal(retried.unchanged.controls.clientId, "");
    assert.equal(retried.unchanged.controls.engagementId, "", "the sole visible engagement is never inferred by the script");
    assert.equal(retried.unchanged.controls.projectId, "");

    const again = await send(base, { method: "POST", path: retried.unchanged.action, form: retried.unchanged.controls });
    assert.equal(again.status, 400, "an unchanged empty retry is refused again");
    assert.match(alertText(new Page(again.body)), /Choose a client, engagement or project\./);
    assert.equal(ledgerOf(store), "[]", "the refused retry writes nothing");

    assert.equal(retried.chosen.labels.client, "Northwind Advisory");
    assert.equal(retried.chosen.selected.engagement, "", "choosing a client never infers its sole engagement");
    assert.equal(retried.chosen.selected.project, "", "the conflicting project is not kept against an empty engagement");
    assert.equal(retried.selected.action, "/new/time-entry");
    assert.equal(retried.selected.controls.engagementId, "");
    const unresolved = await send(base, { method: "POST", path: retried.selected.action, form: retried.selected.controls });
    assert.equal(unresolved.status, 400, "a missing engagement is refused with its own message");
    const unresolvedPage = new Page(unresolved.body);
    const unresolvedScope = editorScope(unresolvedPage, "manual");
    assert.equal(placementChoice(unresolvedPage, unresolvedScope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(unresolvedPage, unresolvedScope, "engagement").value, "", "Engagement stays empty");
    assert.equal(namedControl(unresolvedPage, unresolvedScope, "engagementId").reason, "Choose an engagement for this client.");
    assert.equal(namedControl(unresolvedPage, unresolvedScope, "minutes").value, "30", "the entered minutes are preserved");
    assert.equal(ledgerOf(store), "[]", "the refused missing engagement writes nothing");

    const saved = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: { ...retried.selected.controls, engagementId: "engagement-1" },
    });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entry = onlyEntry(store);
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
      form: { date: "2026-12-18", minutes: "30", kind: "prep", type: "billable", description: "Planned", rate: "80", action: "draft" },
    });
    assert.equal(refused.status, 400, "a draft still needs a placement");
    const refusedPage = new Page(refused.body);
    const scope = editorScope(refusedPage, "manual");
    assert.equal(placementChoice(refusedPage, scope, "client").value, "");
    assert.equal(placementChoice(refusedPage, scope, "engagement").value, "");
    assert.equal(placementChoice(refusedPage, scope, "project").value, "");
    assert.match(alertText(refusedPage), /Choose a client, engagement or project\./);
    assert.equal(ledgerOf(store), "[]", "the refusal writes nothing");

    const draft = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openRendered(page, base, refused.body);
      const initial = await readEditor(page);
      const serialized = await serializeEditor(page, "draft");
      return { initial, serialized };
    });
    assert.deepEqual(draft.initial.selected, { client: "", engagement: "", project: "" }, "a correction never applies the fresh default");
    assert.equal(draft.serialized.controls.action, "draft");
    assert.equal(draft.serialized.controls.clientId, "");
    assert.equal(draft.serialized.controls.engagementId, "");
    assert.equal(draft.serialized.controls.projectId, "");
    const retried = await send(base, { method: "POST", path: draft.serialized.action, form: draft.serialized.controls });
    assert.equal(retried.status, 400, "an unchanged draft retry is refused");
    assert.match(alertText(new Page(retried.body)), /Choose a client, engagement or project\./);
    assert.equal(ledgerOf(store), "[]", "the ledger stays empty");
  });

  it("requires a client for a submitted engagement alone and keeps a cross-client submission nonempty", async () => {
    const { store, base } = await startApp({ seed: seedSecondClientSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const engagementOnly = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: secondClientCorrection({ engagementId: "engagement-3" }),
    });
    assert.equal(engagementOnly.status, 400, "a missing client is refused explicitly");
    const engagementPage = new Page(engagementOnly.body);
    const engagementScope = editorScope(engagementPage, "manual");
    assert.equal(placementChoice(engagementPage, engagementScope, "client").value, "", "no stored client is invented");
    assert.equal(placementChoice(engagementPage, engagementScope, "engagement").value, "engagement-3", "the visible engagement stays selected for the missing client");
    assert.equal(namedControl(engagementPage, engagementScope, "clientId").reason, "Choose a client.");
    assert.equal(namedControl(engagementPage, engagementScope, "engagementId").invalid, false, "Engagement itself is not blamed");
    assert.match(alertText(engagementPage), /minutes must be a whole number of at least 1\./);
    assert.equal(ledger().length, 0);

    const foreign = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: secondClientCorrection({ clientId: "client-1", engagementId: "engagement-3" }),
    });
    assert.equal(foreign.status, 400, "a foreign engagement is refused");
    const foreignPage = new Page(foreign.body);
    const foreignScope = editorScope(foreignPage, "manual");
    assert.equal(placementChoice(foreignPage, foreignScope, "client").value, "client-1");
    assert.equal(placementChoice(foreignPage, foreignScope, "engagement").value, "", "a cross-client engagement displays the empty choice");
    assert.equal(namedControl(foreignPage, foreignScope, "engagementId").reason, FOREIGN_ENGAGEMENT_REASON);
    assert.equal(ledger().length, 0, "the refusals write nothing");

    const initialized = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, foreign.body);
      const initial = await readEditor(browser);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="client"]').selectOption("client-2");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-3");
      await form.locator('[data-field="minutes"]').fill("40");
      const state = await readEditor(browser);
      return { initial, state, serialized: await serializeEditor(browser, "confirm") };
    });
    assert.deepEqual(initialized.initial.selected, { client: "client-1", engagement: "", project: "" });
    assert.equal(initialized.state.labels.client, "South");
    assert.equal(initialized.state.labels.engagement, "Support");
    assert.equal(initialized.state.rate, "", "the rate box stays empty");
    assert.equal(initialized.serialized.controls.clientId, "client-2");
    assert.equal(initialized.serialized.controls.engagementId, "engagement-3");
    assert.equal(initialized.serialized.controls.projectId, "");

    const saved = await send(base, { method: "POST", path: initialized.serialized.action, form: initialized.serialized.controls });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const entries = ledger();
    assert.equal(entries.length, 1, "exactly one entry is committed");
    assert.equal(entries[0]!.clientId, "client-2");
    assert.equal(entries[0]!.engagementId, "engagement-3");
    assert.equal(entries[0]!.projectId, undefined, "no project was supplied or invented");
    assert.equal(entries[0]!.minutes, 40);
  });

  it("keeps an unavailable submitted project selected, explains it and resolves it by replacement or clearing (D2)", async () => {
    async function archivedProject(): Promise<{ store: Store; base: string; body: string }> {
      const { store, base } = await startApp({ seed: seedCorrectionSite });
      const chosen = await withScriptlessPage(async (browser) => {
        const fresh = await send(base, { path: "/new/time-entry" });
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
      assert.equal(chosen.controls.clientId, "client-1");
      assert.equal(chosen.controls.engagementId, "engagement-1");
      assert.equal(chosen.controls.projectId, "project-1");
      await store.setArchived("project", "project-1", true);
      const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(refused.status, 400, "zero minutes is refused while the project is unavailable");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
      return { store, base, body: refused.body };
    }

    const { store, base, body } = await archivedProject();
    const page = new Page(body);
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry");
    const minutesAssociation = fieldAssociation(page, scope, "minutes");
    assert.equal(minutesAssociation.invalid, true, "Minutes is marked invalid");
    const project = namedControl(page, scope, "projectId");
    assert.equal(project.invalid, true, "Project is marked invalid");
    assert.equal(
      project.reason,
      "Website Refresh is unavailable. Choose another project or select Unassigned.",
      "the reason and remedy are associated with Project",
    );
    assert.equal(placementChoice(page, scope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(page, scope, "engagement").label, "Spring Planning Review");
    assert.equal(placementChoice(page, scope, "project").value, "project-1");
    assert.equal(placementChoice(page, scope, "project").label, "Website Refresh (unavailable)");
    assert.deepEqual(
      placementOptionsOf(page, scope, "project").map((option) => [option.value, option.label, option.selectable]),
      [
        ["", "Unassigned", true],
        ["project-1", "Website Refresh (unavailable)", true],
        ["project-2", "Review", true],
      ],
    );
    const summary = alertText(page);
    assert.equal(occurrences(summary, "minutes must be a whole number of at least 1."), 1, "the Minutes message is stated once");
    assert.equal(occurrences(summary, UNAVAILABLE_PROJECT_REASON), 1, "the unavailable-project explanation is stated once");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const retried = await withScriptlessPage(async (browser) => {
      await browser.setContent(body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      const state = await readEditor(browser);
      const confirming = await serializeEditor(browser, "confirm");
      return { state, confirming, drafted: await serializeEditor(browser, "draft") };
    });
    assert.equal(retried.confirming.controls.projectId, "project-1", "the unavailable project survives serialization");
    assert.equal(retried.confirming.controls.minutes, "30");
    assert.equal(retried.drafted.controls.action, "draft", "Save draft submits the retained project too");
    assert.equal(retried.drafted.controls.projectId, "project-1");
    assert.equal(retried.drafted.controls.minutes, "30");
    assert.deepEqual(retried.state.selected, { client: "client-1", engagement: "engagement-1", project: "project-1" });
    for (const attempt of [retried.confirming, retried.drafted]) {
      const again = await send(base, { method: "POST", path: attempt.action, form: attempt.controls });
      assert.equal(again.status, 400, "the unavailable project is refused again through either submitter");
      const againPage = new Page(again.body);
      const againScope = editorScope(againPage, "manual");
      assert.equal(placementChoice(againPage, againScope, "project").value, "project-1");
      assert.equal(
        namedControl(againPage, againScope, "projectId").reason,
        "Website Refresh is unavailable. Choose another project or select Unassigned.",
        "the unavailable choice stays identified",
      );
    }
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refused retries write nothing");

    // Scripted replacement and clearing resolve the unavailable project in place.
    for (const choice of ["project-2", ""] as const) {
      const fresh = await archivedProject();
      const resolved = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
        await openRendered(browser, fresh.base, fresh.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-placement-select="project"]').selectOption(choice);
        const state = await readEditor(browser);
        return { state, serialized: await serializeEditor(browser, "confirm") };
      });
      assert.equal(resolved.serialized.controls.projectId, choice, "the project replacement or clearing is submitted");
      assert.equal(resolved.serialized.controls.engagementId, "engagement-1");
      assert.equal(resolved.state.selected.project, choice);
      assert.equal(resolved.state.projectReason, "", "the obsolete explanation is removed on replacement");
      const saved = await send(fresh.base, { method: "POST", path: resolved.serialized.action, form: resolved.serialized.controls });
      assert.equal(saved.status, 303, `${choice === "" ? "Unassigned" : "Review"} saves the correction`);
      const entries = fresh.store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1, "exactly one entry is committed");
      assert.equal(entries[0]!.projectId, choice === "" ? undefined : "project-2");
      assert.equal(entries[0]!.engagementId, "engagement-1");
      assert.equal(entries[0]!.state, "confirmed");
    }

    // Scriptless replacement and clearing keep working without the page script.
    for (const choice of ["project-2", ""] as const) {
      const fresh = await archivedProject();
      const resolved = await withScriptlessPage(async (browser) => {
        await browser.setContent(fresh.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-placement-select="project"]').selectOption(choice);
        const state = await readEditor(browser);
        return { state, serialized: await serializeEditor(browser, "confirm") };
      });
      assert.equal(resolved.serialized.controls.projectId, choice, "the scriptless project replacement or clearing is submitted");
      assert.equal(resolved.serialized.controls.engagementId, "engagement-1");
      assert.equal(resolved.state.selected.project, choice);
      const saved = await send(fresh.base, { method: "POST", path: resolved.serialized.action, form: resolved.serialized.controls });
      assert.equal(saved.status, 303, `${choice === "" ? "Unassigned" : "Review"} saves the scriptless correction`);
      const entries = fresh.store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1, "exactly one entry is committed");
      assert.equal(entries[0]!.projectId, choice === "" ? undefined : "project-2");
      assert.equal(entries[0]!.engagementId, "engagement-1");
      assert.equal(entries[0]!.state, "confirmed");
    }
  });

  it("escapes stored project, engagement and label text in every correction explanation", async () => {
    const { store, base } = await startApp({
      seed: async (seeded) => {
        await seeded.createClient({ name: "Northwind Advisory" });
        await seeded.createEngagement({ clientId: "client-1", name: `<b>Spring</b> & Co`, hourlyRate: 100, roundingRule: "quarter_hour" });
        await seeded.createEngagement({ clientId: "client-1", name: "Retainer \"x\"", hourlyRate: 200, roundingRule: "half_hour" });
        await seeded.createProject({ engagementId: "engagement-1", name: `<i>Site</i> & Co` });
        await seeded.createProject({ engagementId: "engagement-1", name: "Review" });
      },
    });
    await store.setArchived("project", "project-2", true);
    const archived = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-1", projectId: "project-2" }),
    });
    assert.equal(archived.status, 400, "an archived project is refused");
    assert.equal(archived.body.includes("<i>Site"), false, "no raw markup from the stored project name is emitted");
    assert.equal(
      archived.body.includes("Review (unavailable)"),
      true,
      "the stored project name is escaped once as text",
    );
    assert.ok(
      archived.body.includes("Review is unavailable. Choose another project or select Unassigned."),
      "the reason names the escaped stored project",
    );
    const unknown = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-1", projectId: `"><img src=x onerror=alert(1)>` }),
    });
    assert.equal(unknown.status, 400, "an unknown project is refused");
    assert.equal(unknown.body.includes("<img src=x"), false, "no raw image tag is emitted");
    assert.ok(
      unknown.body.includes("&lt;img src=x onerror=alert(1)&gt; (unavailable)"),
      "the submitted id is the escaped fallback label",
    );

    const mismatched = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-2", projectId: "project-1" }),
    });
    assert.equal(mismatched.status, 400, "the mismatched visible pair is refused");
    assert.equal(mismatched.body.includes("<i>Site"), false, "no raw markup from the stored project name is emitted");
    assert.equal(mismatched.body.includes("<b>Spring"), false, "no raw markup from the stored engagement name is emitted");
    assert.ok(
      mismatched.body.includes("&lt;i&gt;Site&lt;/i&gt; &amp; Co belongs to &lt;b&gt;Spring&lt;/b&gt; &amp; Co, not Retainer &quot;x&quot;."),
      "the explanation names the escaped stored labels once each",
    );
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "no refusals write an entry");
  });

  it("displays an archived engagement as the empty choice, explains it on Engagement and saves an explicit replacement (D1)", async () => {
    for (const submitter of ["confirm", "draft"] as const) {
      const { store, base } = await startApp({ seed: seedReplacementSite });
      const ledger = (): readonly { engagementId: string }[] => store.snapshot().timeEntries ?? [];
      const fresh = await send(base, { path: "/new/time-entry" });
      assert.equal(fresh.status, 200);
      const chosen = await withScriptlessPage(async (browser) => {
        await browser.setContent(fresh.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-field="kind"]').selectOption("prep");
        await form.locator('[data-field="type"]').selectOption("billable");
        await form.locator('[data-field="description"]').fill("Planning");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(chosen.controls.clientId, "client-1");
      assert.equal(chosen.controls.engagementId, "engagement-1");
      assert.equal(chosen.controls.projectId, "");
      assert.equal(chosen.controls.rate, "", "the empty box submits no own rate");
      await store.setArchived("engagement", "engagement-1", true);
      const refused = await send(base, { method: "POST", path: chosen.action, form: chosen.controls });
      assert.equal(refused.status, 400, `${submitter} refuses an engagement archived before the write`);
      assert.equal(ledger().length, 0, "the refusal writes nothing");
      const refusedPage = new Page(refused.body);
      const refusedScope = editorScope(refusedPage, "manual");
      assert.equal(placementChoice(refusedPage, refusedScope, "engagement").value, "", "the archived engagement displays the empty choice");
      assert.equal(
        placementOptionsOf(refusedPage, refusedScope, "engagement").some((option) => option.value === "engagement-1"),
        false,
        "the archived engagement is no longer offered",
      );
      assert.equal(
        placementOptionsOf(refusedPage, refusedScope, "engagement").some((option) => option.value === "engagement-2"),
        true,
        "the visible replacement stays selectable",
      );
      assert.equal(namedControl(refusedPage, refusedScope, "engagementId").reason, "Spring Planning Review is unavailable. Choose another engagement.");
      assert.equal(occurrences(alertText(refusedPage), "Spring Planning Review is unavailable. Choose another engagement."), 1);
      assert.equal(namedControl(refusedPage, refusedScope, "rate").value, "", "the empty rate control stays empty");

      const replaced = await withScriptlessPage(async (browser) => {
        await browser.setContent(refused.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        await form.locator('[data-field="minutes"]').fill("30");
        return await serializeEditor(browser, submitter);
      });
      assert.equal(replaced.controls.engagementId, "engagement-2", "the explicit replacement is submitted");
      assert.equal(replaced.controls.rate, "", "the empty rate control is left untouched");
      assert.equal(replaced.controls.minutes, "30");
      const saved = await send(base, { method: "POST", path: replaced.action, form: replaced.controls });
      assert.equal(saved.status, 303, `${submitter} saves the replacement`);
      assert.equal(saved.headers.location, "/time");
      const entry = onlyEntry(store);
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
    }
  });

  it("refuses a Client only correction while Annual is the sole visible engagement (D2)", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    const opened = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-1", projectId: "project-1" }, { minutes: "0" }),
    });
    assert.equal(opened.status, 400, "zero minutes opens the correction");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);
    await store.setArchived("engagement", "engagement-1", true);
    const clientOnly = await withScriptlessPage(async (browser) => {
      await browser.setContent(opened.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("");
      await form.locator('[data-field="minutes"]').fill("30");
      return await serializeEditor(browser, "confirm");
    });
    assert.equal(clientOnly.controls.engagementId, "", "Client only submits the empty engagement value");
    const refused = await send(base, { method: "POST", path: clientOnly.action, form: clientOnly.controls });
    assert.equal(refused.status, 400, "a missing engagement is refused even with a sole visible replacement");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(page, scope, "engagement").value, "", "Engagement stays empty while Annual is offered");
    assert.equal(
      placementOptionsOf(page, scope, "engagement").some((option) => option.value === "engagement-2"),
      true,
      "Annual Advisory Retainer is offered",
    );
    assert.equal(namedControl(page, scope, "engagementId").reason, "Choose an engagement for this client.");
    assert.equal(occurrences(alertText(page), "Choose an engagement for this client."), 1);
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const scripted = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const initial = await readEditor(browser);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-placement-select="project"]').selectOption("");
      const chosen = await readEditor(browser);
      return { initial, chosen, serialized: await serializeEditor(browser, "confirm") };
    });
    assert.deepEqual(scripted.initial.selected, { client: "client-1", engagement: "", project: "project-1" });
    assert.equal(scripted.initial.rate, "", "the rate box stays empty");
    assert.equal(
      scripted.initial.rule,
      "Choose an engagement to see its rounding rule.",
      "no incompatible engagement supplies a rounding rule",
    );
    assert.equal(scripted.chosen.selected.engagement, "engagement-2");
    assert.equal(scripted.chosen.rule, "Nearest half hour", "the chosen compatible engagement drives the rule");
    assert.equal(scripted.serialized.controls.engagementId, "engagement-2");
    const saved = await send(base, { method: "POST", path: scripted.serialized.action, form: scripted.serialized.controls });
    assert.equal(saved.status, 303);
    const entry = onlyEntry(store);
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.projectId, undefined);
    assert.equal(entry.rate, 200, "the empty box inherits Annual's price");
  });

  it("D1: an unresolved manual submission shows actual minutes, the pending rule and dashes, and keeps its inputs and errors", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "",
        date: "2026-12-18",
        minutes: "20",
        rate: "",
        kind: "prep",
        type: "billable",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "a missing engagement is refused");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(namedControl(page, scope, "engagementId").reason, "Choose an engagement for this client.");
    assert.equal(namedControl(page, scope, "minutes").value, "20", "the entered minutes are retained");
    assert.equal(namedControl(page, scope, "rate").value, "", "the empty rate stays empty");
    await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      const card = await readScriptlessCard(browser);
      assert.equal(card.submittedVisible, true, "the submitted calculation is shown for the unresolved refusal");
      assert.equal(card.submittedMinutes, "20 min", "the last calculation keeps the actual minutes");
      assert.equal(card.submittedHours, "—", "an unresolved placement claims no rounded hours");
      assert.equal(card.submittedRule, "Choose an engagement to see its rounding rule.", "the pending rule is named");
      assert.equal(card.submittedMultiplier, "—", "an unresolved placement claims no multiplier");
      assert.equal(card.submittedAmount, "—", "an unresolved placement claims no amount");
      assert.equal(card.neutralVisible, false, "the scriptless neutral row stays hidden while the pending row is shown");
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-1");
      const chosen = await readScriptlessCard(browser);
      assert.equal(chosen.neutralVisible, true, "choosing an engagement withdraws the pending dashes");
      assert.equal(chosen.source, "Engagement rate · $100.00 per hour Spring Planning Review", "the chosen pair names its source");
    });
  });

  it("D1: a missing client, a foreign engagement and a literal override leave the pending dashes and their errors", async () => {
    const { store, base } = await startApp({ seed: seedSecondClientSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const submit = async (placement: Record<string, string>, extra: Record<string, string>) => {
      const reply = await send(base, {
        method: "POST",
        path: "/new/time-entry",
        form: {
          ...placement,
          date: "2026-12-18",
          minutes: "20",
          kind: "prep",
          type: "billable",
          description: "Planning",
          action: "confirm",
          ...extra,
        },
      });
      assert.equal(reply.status, 400, "an unresolved placement is refused");
      assert.equal(ledger().length, 0, "the refusal writes nothing");
      return reply.body;
    };
    const missingClient = await submit({ clientId: "", engagementId: "engagement-1" }, { rate: "" });
    const missingPage = new Page(missingClient);
    const missingScope = editorScope(missingPage, "manual");
    assert.equal(namedControl(missingPage, missingScope, "clientId").reason, "Choose a client.");
    assert.equal(placementChoice(missingPage, missingScope, "engagement").value, "engagement-1", "the retained engagement stays selected");
    assert.equal(namedControl(missingPage, missingScope, "minutes").value, "20", "the entered minutes are retained");
    const foreign = await submit({ clientId: "client-1", engagementId: "engagement-3" }, { rate: "80" });
    const foreignPage = new Page(foreign);
    const foreignScope = editorScope(foreignPage, "manual");
    assert.equal(placementChoice(foreignPage, foreignScope, "engagement").value, "", "a foreign engagement shows the empty choice");
    assert.equal(namedControl(foreignPage, foreignScope, "engagementId").reason, FOREIGN_ENGAGEMENT_REASON);
    assert.equal(namedControl(foreignPage, foreignScope, "rate").value, "80", "the literal override is retained");
    await withScriptlessPage(async (browser) => {
      for (const body of [missingClient, foreign]) {
        await openScriptless(body, browser);
        const card = await readScriptlessCard(browser);
        assert.equal(card.submittedRule, "Choose an engagement to see its rounding rule.", "the pending rule stays visible");
        assert.equal(card.submittedMinutes, "20 min", "the actual minutes stay visible");
        assert.equal(card.submittedHours, "—", "no rounded hours are claimed for an unresolved placement");
        assert.equal(card.submittedMultiplier, "—", "no multiplier is claimed for an unresolved placement");
        assert.equal(card.submittedAmount, "—", "no amount is claimed for an unresolved placement");
        assert.equal(card.multiplier, "—", "the live row shows a multiplier dash");
        assert.equal(card.amount, "—", "the live row shows an amount dash");
        assert.equal(card.neutralVisible, false, "the neutral row stays hidden beside the pending row");
        assert.equal(card.liveVisible, true, "the pending row is visible without a script");
      }
      await openScriptless(foreign, browser);
      assert.equal(await browser.locator("[data-rate-input]").first().inputValue(), "80", "the literal override stays in the rate control");
      const overridden = await readScriptlessCard(browser);
      assert.equal(overridden.amount, "—", "a literal override claims no amount while pending");
    });
  });

  it("D1: the live manual card is pending until Spring is chosen, keeps its literal override, and Reset restores the calculation", async () => {
    const { base } = await startApp({ seed: seedCorrectionSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, fresh.body, 200);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      assert.equal(await form.locator('[data-placement-select="engagement"]').inputValue(), "", "Engagement starts empty");
      await form.locator('[data-field="minutes"]').fill("20");
      const pending = await readAmountCard(browser);
      assert.equal(pending.minutes, "20 min", "the entered minutes are shown while pending");
      assert.equal(pending.hours, "—", "an unresolved placement shows no rounded hours");
      assert.equal(pending.rule, "Choose an engagement to see its rounding rule.", "the pending rule is named");
      assert.equal(pending.ruleRow, "Choose an engagement to see its rounding rule.", "no engagement link joins the pending rule");
      assert.equal(pending.multiplier, "—", "an unresolved placement shows no multiplier");
      assert.equal(pending.amount, "—", "an unresolved placement shows no amount");
      assert.equal(pending.source, "Choose an engagement to see its rate.", "the source prompts for an engagement");
      assert.equal(pending.helpVisible, true, "the applicable-rate help is visible");
      assert.ok(
        pending.help.startsWith("Choose an engagement to see its applicable rate."),
        "the help begins with the selection guidance",
      );
      assert.equal(
        pending.links.filter((link) => link.visible).length,
        0,
        "no engagement link is visible while pending",
      );
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      const overridden = await readAmountCard(browser);
      assert.equal(overridden.rate, "80", "the literal override stays in Hourly rate");
      assert.equal(overridden.hours, "—", "a typed override does not price an unresolved placement");
      assert.equal(overridden.multiplier, "—", "a typed override claims no multiplier while pending");
      assert.equal(overridden.amount, "—", "a typed override claims no amount while pending");
      assert.equal(overridden.state, "invalid", "the pending amount claims no priced state");
      assert.equal(await form.locator("[data-rate-reset]").isVisible(), false, "Reset is not offered without a compatible engagement");
      await form.locator("[data-rate-input]").fill("");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      const chosen = await readAmountCard(browser);
      assert.equal(chosen.rule, "Nearest quarter hour", "the chosen engagement supplies its rule");
      assert.equal(chosen.ruleRow, "Nearest quarter hour · Spring Planning Review", "the rule row links the chosen engagement");
      const visibleLinks = chosen.links.filter((link) => link.visible);
      assert.deepEqual(
        visibleLinks.map((link) => ({ name: link.name, href: link.href })),
        [{ name: "Spring Planning Review", href: "/engagements/engagement-1" }],
        "the chosen engagement is the one visible link",
      );
      assert.equal(chosen.source, "Engagement rate · $100.00 per hour Spring Planning Review", "the source names the engagement rate and owner");
      assert.match(chosen.help, /Leave blank to use this rate: Engagement rate · \$100\.00 per hour from Spring Planning Review\./u, "the help names the applicable reference");
      assert.equal(chosen.hours, "0.25 h", "twenty minutes at quarter-hour rounding is a quarter hour");
      assert.equal(chosen.multiplier, "0.25 h × $100.00", "the multiplier uses the inherited price");
      assert.equal(chosen.amount, "$25.00", "a quarter hour at $100.00 is $25.00");
      await form.locator("[data-rate-input]").fill("80");
      await form.locator("[data-rate-input]").dispatchEvent("input");
      assert.equal((await readAmountCard(browser)).amount, "$20.00", "the override prices the quarter hour");
      const reset = form.locator("[data-rate-reset]");
      assert.equal(await reset.isVisible(), true, "Reset is offered beside a compatible override");
      assert.match((await reset.getAttribute("aria-label")) ?? "", /\$100\.00/u, "Reset names the rate it restores");
      await reset.click();
      const restored = await readAmountCard(browser);
      assert.equal(restored.rate, "", "Reset clears the override");
      assert.equal(restored.amount, "$25.00", "Reset restores the inherited total");
      assert.equal(restored.minutes, "20 min", "Reset keeps the entered minutes");
    });
  });

  it("applies both ownership filters on every placement change but initialization (F3)", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "", projectId: "project-1" }),
    });
    assert.equal(refused.status, 400, "a missing engagement is refused");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");
    const journey = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const initial = await readEditor(browser);
      await form.locator('[data-placement-select="project"]').selectOption("");
      const cleared = await readEditor(browser);
      await form.locator('[data-placement-select="project"]').selectOption("project-1");
      const reopened = await readEditor(browser);
      return { initial, cleared, reopened, serialized: await serializeEditor(browser, "confirm") };
    });
    assert.equal(journey.initial.selected.project, "project-1", "initialization keeps the submitted project for explicit correction");
    assert.equal(
      journey.initial.projects.find((option) => option.value === "project-1")?.selectable,
      true,
      "the retained submitted project stays available for correction",
    );
    assert.equal(journey.initial.projects.find((option) => option.value === "project-2")?.selectable, false, "an unowned ordinary project is withheld while no engagement is chosen");
    assert.equal(journey.cleared.selected.project, "", "Unassigned clears the retained project");
    assert.equal(journey.cleared.projects.find((option) => option.value === "project-1")?.selectable, false, "the cleared project is withheld against the empty engagement");
    assert.equal(journey.reopened.selected.project, "", "re-picking an incompatible project after a parent change is cleared again");
    assert.equal(journey.serialized.controls.projectId, "");
  });

  it("replaces a visible incompatible project scriptlessly and explains Annual with Website Refresh (D1)", async () => {
    const { store, base } = await startApp({ seed: seedReplacementSite });
    const ledger = (): readonly unknown[] => store.snapshot().timeEntries ?? [];
    const conflictReason =
      "Website Refresh belongs to Spring Planning Review, not Annual Advisory Retainer. Choose another project or select Unassigned.";
    // D3 opens on a zero-minute submission whose project belongs to another
    // engagement: both independent problems are stated, each on its control.
    const zero = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-2", projectId: "project-1" }, { minutes: "0" }),
    });
    assert.equal(zero.status, 400, "zero minutes with a foreign project is refused");
    const zeroPage = new Page(zero.body);
    const zeroScope = editorScope(zeroPage, "manual");
    assert.equal(fieldAssociation(zeroPage, zeroScope, "minutes").invalid, true, "Minutes is marked invalid");
    const zeroReasons = ["minutes must be a whole number of at least 1.", conflictReason];
    assert.deepEqual(
      alertItems(zeroPage),
      zeroReasons,
      "the opening alert lists the Minutes reason and the named project conflict once each, in order",
    );
    assert.equal(
      alertText(zeroPage),
      zeroReasons.join(""),
      "the complete decoded opening alert is those two reasons and no raw diagnostic",
    );
    assert.equal(namedControl(zeroPage, zeroScope, "projectId").reason, conflictReason, "the project conflict is linked to Project");
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    // Changing only Minutes and confirming leaves the unchanged conflict as the
    // complete alert and the linked Project reason, and removes the raw wording.
    const corrected = await withScriptlessPage(async (browser) => {
      await browser.setContent(zero.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      return await serializeEditor(browser, "confirm");
    });
    assert.equal(corrected.controls.minutes, "30", "the corrected Minutes are submitted");
    assert.equal(corrected.controls.projectId, "project-1", "the foreign project is retained");
    const refused = await send(base, { method: "POST", path: corrected.action, form: corrected.controls });
    assert.equal(refused.status, 400, "the unchanged conflict is refused again once Minutes is valid");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(placementChoice(page, scope, "client").label, "Northwind Advisory");
    assert.equal(placementChoice(page, scope, "engagement").label, "Annual Advisory Retainer");
    assert.equal(placementChoice(page, scope, "project").value, "project-1", "the conflicting project stays selected");
    assert.equal(placementChoice(page, scope, "project").label, "Website Refresh");
    assert.equal(alertText(page), conflictReason, "the complete decoded alert is the named conflict and its remedy, with no raw diagnostic");
    assert.deepEqual(
      alertItems(page),
      [conflictReason],
      "the whole alert lists exactly the named conflict",
    );
    const project = namedControl(page, scope, "projectId");
    assert.equal(project.invalid, true, "Project is marked invalid");
    assert.equal(project.reason, conflictReason, "the linked Project reason reads exactly as the alert");
    assert.equal(occurrences(alertText(page), conflictReason), 1, "the conflict is stated once");
    assert.deepEqual(
      placementOptionsOf(page, scope, "project").filter((option) => option.value !== "").map((option) => [option.value, option.selectable]),
      [["project-1", true], ["project-2", true], ["project-3", true]],
      "every visible project stays selectable, including the conflicting one",
    );
    assert.equal(
      placementOptionsOf(page, scope, "engagement").every((option) => option.selectable),
      true,
      "every visible engagement stays selectable",
    );
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    // Archiving the retained project and retrying the exact retained selection
    // shows the unavailable reason once in the alert and beneath Project.
    await store.setArchived("project", "project-1", true);
    const kept = await withScriptlessPage(async (browser) => {
      await browser.setContent(refused.body);
      return await serializeEditor(browser, "confirm");
    });
    assert.equal(kept.controls.projectId, "project-1", "a scriptless retry retains the submitted project");
    assert.equal(kept.controls.engagementId, "engagement-2");
    const unavailable = await send(base, { method: "POST", path: kept.action, form: kept.controls });
    assert.equal(unavailable.status, 400, "the archived project is refused again");
    const unavailablePage = new Page(unavailable.body);
    const unavailableScope = editorScope(unavailablePage, "manual");
    assert.equal(
      alertText(unavailablePage),
      UNAVAILABLE_PROJECT_REASON,
      "the complete decoded alert is the unavailable project reason and its remedy, with no raw diagnostic",
    );
    assert.deepEqual(
      alertItems(unavailablePage),
      [UNAVAILABLE_PROJECT_REASON],
      "the whole alert lists exactly the unavailable project reason",
    );
    const unavailableProject = namedControl(unavailablePage, unavailableScope, "projectId");
    assert.equal(unavailableProject.invalid, true, "Project is marked invalid for the archived choice");
    assert.equal(unavailableProject.reason, UNAVAILABLE_PROJECT_REASON, "the linked Project reason reads exactly as the alert");
    assert.equal(placementChoice(unavailablePage, unavailableScope, "project").value, "project-1", "the archived choice stays retained");
    assert.equal(placementChoice(unavailablePage, unavailableScope, "project").label, "Website Refresh (unavailable)");
    assert.equal(placementChoice(unavailablePage, unavailableScope, "engagement").label, "Annual Advisory Retainer");
    assert.equal(ledger().length, 0, "the archived refusal writes nothing");

    // Unassigned clears the retained project; Retainer Review then saves.
    const replaced = await withScriptlessPage(async (browser) => {
      await browser.setContent(unavailable.body);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="project"]').selectOption("");
      const cleared = await serializeEditor(browser, "confirm");
      await form.locator('[data-placement-select="project"]').selectOption("project-3");
      return { cleared, serialized: await serializeEditor(browser, "confirm") };
    });
    assert.equal(replaced.cleared.controls.projectId, "", "Unassigned clears the retained project");
    assert.equal(replaced.serialized.controls.projectId, "project-3", "Retainer Review is the selected replacement");
    assert.equal(replaced.serialized.controls.engagementId, "engagement-2");
    const saved = await send(base, { method: "POST", path: replaced.serialized.action, form: replaced.serialized.controls });
    assert.equal(saved.status, 303, "Retainer Review saves the confirmed entry");
    const entry = onlyEntry(store);
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.clientId, "client-1", "the entry inherits Northwind Advisory");
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.projectId, "project-3");
    assert.equal(entry.minutes, 30);
    assert.equal(entry.date, "2026-12-18");
    assert.equal(entry.kind, "prep");
    assert.equal(entry.type, "billable");
    assert.equal(entry.description, "Planning");
    assert.equal(entry.rate, 200, "Annual's rate is inherited");
    assert.equal(entry.roundingRule, "half_hour");

    // The scripted editor opens on the same conflict, shows the linked reason
    // and clears it when the project is explicitly replaced.
    const scripted = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, refused.body);
      const initial = await readEditor(browser);
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="project"]').selectOption("project-3");
      const chosen = await readEditor(browser);
      return { initial, chosen, serialized: await serializeEditor(browser, "confirm") };
    });
    assert.equal(scripted.initial.selected.project, "project-1", "initialization keeps the submitted conflict");
    assert.equal(scripted.initial.projectReason.includes("belongs to Spring Planning Review, not Annual Advisory Retainer"), true);
    assert.equal(scripted.chosen.selected.project, "project-3");
    assert.equal(scripted.chosen.projectReason, "", "the obsolete explanation is removed on replacement");
    assert.equal(scripted.serialized.controls.projectId, "project-3");
    const second = await send(base, { method: "POST", path: scripted.serialized.action, form: scripted.serialized.controls });
    assert.equal(second.status, 303, "the scripted replacement saves");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 2, "the scripted replacement saves a second entry");
    const replacedEntry = entries[1]!;
    assert.equal(replacedEntry.engagementId, "engagement-2", "the scripted replacement keeps Annual Advisory Retainer");
    assert.equal(replacedEntry.projectId, "project-3", "the scripted replacement selects Retainer Review");
    assert.equal(replacedEntry.rate, 200, "Annual's rate is inherited on the scripted replacement");
    assert.equal(replacedEntry.roundingRule, "half_hour", "Annual's rounding rule is inherited on the scripted replacement");
    assert.equal(replacedEntry.minutes, 30, "the corrected Minutes are saved on the scripted replacement");
    assert.equal(replacedEntry.date, "2026-12-18", "the submitted date is saved on the scripted replacement");
    assert.equal(replacedEntry.state, "confirmed", "the scripted replacement is confirmed");
  });

  it("keeps a conflicting correction unresolved through scriptless retries until the project is replaced or cleared", async () => {
    const { store, base } = await startApp({ seed: seedReplacementSite });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: complete({ clientId: "client-1", engagementId: "engagement-2", projectId: "project-1" }),
    });
    assert.equal(refused.status, 400);
    for (const replacement of ["project-3", ""] as const) {
      const { store: freshStore, base: freshBase } = await startApp({ seed: seedReplacementSite });
      const again = await send(freshBase, {
        method: "POST",
        path: "/new/time-entry",
        form: complete({ clientId: "client-1", engagementId: "engagement-2", projectId: "project-1" }),
      });
      assert.equal(again.status, 400);
      const resolved = await withScriptlessPage(async (browser) => {
        await browser.setContent(again.body);
        const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await form.locator('[data-placement-select="project"]').selectOption(replacement);
        return await serializeEditor(browser, "confirm");
      });
      assert.equal(resolved.controls.projectId, replacement, "the scriptless replacement is submitted");
      const saved = await send(freshBase, { method: "POST", path: resolved.action, form: resolved.controls });
      assert.equal(saved.status, 303, `${replacement === "" ? "Unassigned" : "Retainer Review"} saves`);
      const entry = onlyEntry(freshStore);
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, replacement === "" ? undefined : replacement);
    }
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "no unresolved conflict writes an entry");
  });

  it("groups Engagement guidance on a refused confirmation and saves the correction", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    assert.equal(ledgerOf(store), "[]", "the retainer ledger starts empty");
    let refusedBody = "";
    await withDetachedPage({ width: 390, theme: "light" }, async (page) => {
      await page.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      assert.equal(await form.locator('[data-placement-select="client"]').inputValue(), "client-1", "Client starts at Northwind Advisory");
      assert.equal(await form.locator('[data-placement-select="engagement"]').inputValue(), "", "Engagement starts empty");
      assert.equal(await form.locator('[data-placement-select="project"]').inputValue(), "", "Project starts Unassigned");
      await form.locator('[data-field="date"]').fill("2026-12-18");
      await form.locator('[data-field="minutes"]').fill("0");
      await form.locator('[data-field="kind"]').selectOption("prep");
      await form.locator('[data-field="type"]').selectOption("billable");
      await form.locator('[data-field="description"]').fill("Planning");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate stays blank");
      const navigation = page.waitForNavigation({ waitUntil: "load" });
      navigation.catch(() => undefined);
      const response = page.waitForResponse(
        (candidate) =>
          candidate.url() === new URL("/new/time-entry", base).href && candidate.request().method() === "POST",
      );
      const [reply] = await Promise.all([
        response,
        navigation,
        form.locator('button[name="action"][value="confirm"]').click(),
      ]);
      assert.equal(reply.status(), 400, "the empty Engagement confirmation is refused");
      refusedBody = await reply.text();
    });
    assertGroupedRefusal(refusedBody, { minutes: "0", minutesReason: true });
    assert.equal(ledgerOf(store), "[]", "the refused confirmation writes nothing");

    const live = await withDetachedPage({ width: 390, theme: "light" }, async (page) => {
      await openRendered(page, base, refusedBody);
      const editor = await readEditor(page);
      assert.equal(editor.minutes, "0", "the refund retains the zero minutes in the served form");
      assert.equal(editor.engagementReason, ENGAGEMENT_CHOICE_REASON, "Engagement's own reason is read from its described control");
      const grouping = await readRefusedGrouping(page);
      return { editor, grouping };
    });
    assert.equal(live.editor.action, "/new/time-entry");
    assert.deepEqual(live.editor.selected, { client: "client-1", engagement: "", project: "" });
    assert.equal(live.editor.labels.engagement, "Choose an engagement");
    assert.equal(live.editor.labels.project, "Unassigned");
    assert.equal(live.editor.minutes, "0");
    assert.equal(live.editor.rate, "", "the blank rate survives initialization");
    assertVisibleGrouping(live.grouping);
    assert.equal(live.grouping.minutesReason, "minutes must be a whole number of at least 1.", "Minutes keeps its own reason");
    assert.equal(ledgerOf(store), "[]", "the grouped refusal writes nothing");

    await withDetachedPage({ width: 390, theme: "light" }, async (page) => {
      await page.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/new/time-entry" && route.request().method() === "GET") {
          await route.fulfill({ status: 400, contentType: "text/html; charset=utf-8", body: refusedBody });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.continue();
      });
      await page.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await form.locator('[data-field="minutes"]').fill("30");
      assert.equal(await form.locator('[data-field="date"]').inputValue(), "2026-12-18", "the date is still retained");
      assert.equal(await form.locator('[data-field="kind"]').inputValue(), "prep", "Kind is still retained");
      assert.equal(await form.locator('[data-field="type"]').inputValue(), "billable", "Type is still retained");
      assert.equal(await form.locator('[data-field="description"]').inputValue(), "Planning", "the description is still retained");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate is still blank");
      assert.equal(await form.locator('[data-placement-select="project"]').inputValue(), "", "Project stays Unassigned");
      await Promise.all([
        page.waitForURL((url) => new URL(url).pathname === "/time", { timeout: 15000 }),
        form.locator('button[name="action"][value="confirm"]').click(),
      ]);
    });
    const entry = onlyEntry(store);
    assert.equal(entry.clientId, "client-1", "the entry belongs to Northwind Advisory");
    assert.equal(entry.engagementId, "engagement-1", "the entry belongs to Spring Planning Review");
    assert.equal(entry.projectId, undefined, "the entry carries no project");
    assert.equal(entry.state, "confirmed", "the entry is confirmed");
    assert.equal(entry.minutes, 30, "the corrected 30 minutes are stored");
    assert.equal(entry.date, "2026-12-18", "the submitted date is stored");
    assert.equal(entry.kind, "prep", "the submitted kind is stored");
    assert.equal(entry.type, "billable", "the submitted type is stored");
    assert.equal(entry.description, "Planning", "the submitted description is stored");
  });

  it("groups Engagement guidance across scriptless draft refusals and saves the correction", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    assert.equal(ledgerOf(store), "[]", "the retainer ledger starts empty");
    const draftPost = new URL("/new/time-entry", base).href;
    const submitDraft = async (page: BrowserPage) => {
      const navigation = page.waitForNavigation({ waitUntil: "load" });
      navigation.catch(() => undefined);
      const response = page.waitForResponse(
        (candidate) => candidate.url() === draftPost && candidate.request().method() === "POST",
      );
      const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const [reply] = await Promise.all([
        response,
        navigation,
        form.locator('button[name="action"][value="draft"]').click(),
      ]);
      return {
        status: reply.status(),
        body: await reply.text(),
        posted: Object.fromEntries(new URLSearchParams(reply.request().postData() ?? "")),
      };
    };
    await withScriptlessPage(
      async (page) => {
        await page.goto(`${base}/new/time-entry`, { waitUntil: "load" });
        const form = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        assert.equal(await form.locator('[data-placement-select="client"]').inputValue(), "client-1", "Client starts at Northwind Advisory");
        assert.equal(await form.locator('[data-placement-select="engagement"]').inputValue(), "", "Engagement starts empty");
        assert.equal(await form.locator('[data-placement-select="project"]').inputValue(), "", "Project starts Unassigned");
        await form.locator('[data-field="date"]').fill("2026-12-18");
        await form.locator('[data-field="minutes"]').fill("30");
        await form.locator('[data-field="kind"]').selectOption("prep");
        await form.locator('[data-field="type"]').selectOption("billable");
        await form.locator('[data-field="description"]').fill("Planning");
        assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate stays blank");

        const first = await submitDraft(page);
        assert.equal(first.posted["action"], "draft", "Save draft submits the draft action without the page script");
        assert.equal(first.status, 400, "the empty Engagement draft is refused");
        assertGroupedRefusal(first.body, { minutes: "30", minutesReason: false });
        assert.equal(
          (await readEditor(page)).engagementReason,
          ENGAGEMENT_CHOICE_REASON,
          "the scriptless form keeps Engagement's accessible reason",
        );
        assertVisibleGrouping(await readRefusedGrouping(page));
        assert.equal(ledgerOf(store), "[]", "the first draft refusal writes nothing");

        const second = await submitDraft(page);
        assert.equal(second.posted["action"], "draft", "the unchanged retry still asks for a draft");
        assert.equal(second.posted["engagementId"], "", "the retry submits the empty Engagement unchanged");
        assert.equal(second.posted["minutes"], "30", "the retry submits the same 30 minutes unchanged");
        assert.equal(second.posted["description"], "Planning", "the retry submits the same description unchanged");
        assert.equal(second.status, 400, "the unchanged draft retry is refused again");
        assertGroupedRefusal(second.body, { minutes: "30", minutesReason: false });
        const retried = await readEditor(page);
        assert.deepEqual(retried.selected, { client: "client-1", engagement: "", project: "" }, "the second correction keeps the submitted placement");
        assert.equal(retried.labels.client, "Northwind Advisory");
        assert.equal(retried.minutes, "30", "the second correction keeps the 30 minutes");
        assert.equal(retried.rate, "", "the second correction keeps the blank rate");
        assertVisibleGrouping(await readRefusedGrouping(page));
        assert.equal(ledgerOf(store), "[]", "the second draft refusal writes nothing");

        const returned = page.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
        await returned.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
        assert.equal(await returned.locator('[data-placement-select="project"]').inputValue(), "", "Project stays Unassigned");
        await Promise.all([
          page.waitForURL((url) => new URL(url).pathname === "/time", { timeout: 15000 }),
          returned.locator('button[name="action"][value="draft"]').click(),
        ]);
      },
      { width: 390, theme: "light" },
    );
    const entry = onlyEntry(store);
    assert.equal(entry.clientId, "client-1", "the entry belongs to Northwind Advisory");
    assert.equal(entry.engagementId, "engagement-2", "the entry belongs to Annual Advisory Retainer");
    assert.equal(entry.projectId, undefined, "the entry carries no project");
    assert.equal(entry.state, "draft", "the entry is a draft");
    assert.equal(entry.minutes, 30, "the 30 minutes are stored");
    assert.equal(entry.date, "2026-12-18", "the submitted date is stored");
    assert.equal(entry.kind, "prep", "the submitted kind is stored");
    assert.equal(entry.type, "billable", "the submitted type is stored");
    assert.equal(entry.description, "Planning", "the submitted description is stored");
  });
});

describe("the dedicated Time entry pages", () => {
  it("renders the Log time page with the shared shell, one heading and the editor script", async () => {
    const { base } = await startApp();
    const response = await send(base, { path: "/new/time-entry" });
    assert.equal(response.status, 200);
    const page = new Page(response.body);
    const headings = page.elements.filter((element) => element.tag === "h1");
    assert.deepEqual(headings.map((element) => visibleText(element)), ["Log time"], "the page carries one Log time heading");
    const primaryNav = page.elements.find((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Primary");
    assert.ok(primaryNav !== undefined, "the shared navigation is rendered");
    const destinations = page.descendants(primaryNav).filter((element) => element.tag === "a");
    assert.deepEqual(
      destinations.map((anchor) => ({ href: anchor.href, name: visibleText(anchor) })),
      [
        { href: "/", name: "Home" },
        { href: "/search", name: "Search" },
        { href: "/due", name: "Due" },
        { href: "/clients", name: "Clients" },
        { href: "/tasks", name: "Tasks" },
        { href: "/items", name: "Work items" },
        { href: "/meetings", name: "Meetings" },
        { href: "/time", name: "Time" },
      ],
      "the eight Workspace destinations are shared in order",
    );
    const back = page.elements.find((element) => element.tag === "a" && visibleText(element) === "Back to Time");
    assert.ok(back !== undefined, "the heading links back to Time");
    assert.equal(back.href, "/time", "the back link returns to the Time ledger");
    const scope = editorScope(page, "manual");
    assert.equal(attrOf(scope, "action"), "/new/time-entry", "the manual editor posts to the Log time destination");
    const submitters = page
      .descendants(scope)
      .filter((element) => element.tag === "button" && attrOf(element, "name") === "action")
      .map((element) => ({ value: attrOf(element, "value"), label: visibleText(element) }));
    assert.deepEqual(
      submitters,
      [
        { value: "confirm", label: "Confirm entry" },
        { value: "draft", label: "Save draft" },
      ],
      "both manual submitters are offered, in order",
    );
    const client = page.descendants(scope).find((element) => attrOf(element, "data-placement-select") === "client");
    assert.ok(client !== undefined, "the manual editor offers the Client selector");
    const previewText = (hook: string): string =>
      visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === hook)));
    assert.equal(previewText("data-preview-minutes"), "—", "an unentered duration previews a dash");
    assert.equal(previewText("data-preview-hours"), "—", "an unentered duration previews no rounded hours");
    assert.equal(previewText("data-preview-amount"), "—", "an unpriced, incomplete entry previews no amount");
    assert.equal(
      previewText("data-preview-rule"),
      "Choose an engagement to see its rounding rule.",
      "the served page prompts for an engagement instead of claiming a rounding rule",
    );
    assert.ok(
      page.descendants(scope).some((element) => visibleText(element) === "Drafts stay out of invoice totals."),
      "the invoice-totals hint is shown",
    );
    assert.ok(
      visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help")))
        .includes("Choose an engagement to see its applicable rate."),
      "the fresh unresolved form explains that selecting an engagement reveals the applicable rate beneath the rate inset",
    );
    assert.ok(
      String(response.headers["content-security-policy"]).includes(`'${trustedScriptHash("timeEditor")}'`),
      "the response authorizes the selected editor script",
    );
    assert.match(String(response.headers["content-security-policy"]), /scr/i, "the response restricts inline scripts");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, response.body, 200);
      assert.equal(
        await browser.locator("form[data-time-editor][data-mode=\"manual\"]").first().getAttribute("data-live"),
        "true",
        "the fixed editor script initialized the live form",
      );
      assert.equal(await browser.locator("[data-rate-live-title]").innerText(), "Choose an engagement to see its rate.", "the live source prompts for an engagement");
      assert.equal(
        await browser.locator("[data-preview-rule]").first().innerText(),
        "Choose an engagement to see its rounding rule.",
        "the live card prompts for an engagement instead of claiming a rounding rule",
      );
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "—", "the live card withholds an amount until the entry is complete");
      await browser.locator('form[data-time-editor] [data-placement-select="client"]').selectOption("client-1");
      await browser.locator('form[data-time-editor] [data-placement-select="engagement"]').selectOption("engagement-1");
      await browser.locator('form[data-time-editor] [data-field="minutes"]').fill("30");
      assert.equal(await browser.locator("[data-rate-live-title]").innerText(), "Engagement rate · $100.00 per hour", "the live source names the inherited price");
      assert.equal(await browser.locator("[data-rate-live-owner]").innerText(), "Spring Planning Review", "the live source names its owner");
      assert.equal(await browser.locator("[data-preview-amount]").first().innerText(), "$50.00", "the live card prices thirty minutes at the inherited rate");
    });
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

    // The refusal is associated with the End time control the person must change:
    // one alert item, one unique inline target grouped under End time before End date.
    const page = new Page(refused.body);
    const scope = editorScope(page, "timer");
    const instruction = "Choose an end time at or after the timer start.";
    assert.equal(alertText(page), instruction, "the single alert states the lower-bound instruction");
    const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
    assert.equal(alerts.length, 1, "the refusal shows one summary alert");
    const items = page.descendants(alerts[0]).filter((element) => element.tag === "li");
    assert.deepEqual(items.map((item) => visibleText(item)), [instruction], "the alert lists the instruction once");
    const endTime = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-end-time"));
    const endDate = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-end-date"));
    assert.ok(endTime !== undefined && endDate !== undefined, "the timer editor shows its end controls");
    const check = controlReason(page, endTime!, "endTime");
    assert.equal(check.invalid, true, "the End time control is marked invalid");
    assert.equal(check.reason, instruction, "the End time control describes the instruction");
    const inline = page.descendants(scope).filter((element) => attrOf(element, "data-field-error") === "endTime");
    assert.equal(inline.length, 1, "the timer editor shows one inline End time reason");
    assert.equal(visibleText(inline[0]), instruction);
    assert.equal(attrOf(endTime!, "aria-describedby"), attrOf(inline[0], "id"), "the description targets that one element");
    const grouped = page.descendants(scope).filter((element) => attrOf(element, "data-field-errors") === "endTime");
    assert.equal(grouped.length, 1, "the reason sits in one End time grouping");
    assert.equal(page.descendants(grouped[0]).includes(inline[0]), true, "the inline reason is inside its grouping");
    assert.equal(groupedWith(page, grouped[0], endTime!, endDate!), true, "the grouping shares the End time wrapper, not End date");
    const order = page.descendants(scope);
    assert.equal(order.indexOf(inline[0]) < order.indexOf(endDate!), true, "the inline reason appears before End date");
    assert.equal(namedControl(page, scope, "description").value, "Kept text", "the submitted description is retained");
    assert.equal(attrOf(endTime!, "value"), "08:00", "the submitted end time is retained");
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused association changes nothing");
  });

  it("D3: refuses a corrected end after the saved end and clock instant scriptlessly, then saves the 20-minute draft", async () => {
    const app = await startApp({ seed: seedCorrectionSite });
    const { store, base, clock } = app;
    clock.set(localInstant(9, 0));
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", startedAt: "" },
    });
    assert.equal(started.status, 303, "the timer starts at local 09:00");
    const startedAt = store.snapshot().runningTimer!.startedAt;
    assert.equal(startedAt, localInstant(9, 0));
    clock.set(localInstant(10, 0));
    const stopped = await send(base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, description: "Original" },
    });
    assert.equal(stopped.status, 303, "the timer stops into the time-1 draft");
    const draft = storedEntry(store, "time-1")!;
    assert.equal(draft.source, "timer", "time-1 is the stopped timer draft");
    assert.equal(draft.state, "draft");
    assert.equal(draft.minutes, 60, "the saved draft is one hour from 09:00 to 10:00");
    assert.equal(draft.endedAt, localInstant(10, 0));

    clock.set(localInstant(11, 0));
    const shortened = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", endDate: "2026-12-18", endTime: "09:40", description: "Original", state: "draft" },
    });
    assert.equal(shortened.status, 303, "the 09:40 end is saved");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.endedAt, localInstant(9, 40), "the saved end is 09:40");
    assert.equal(saved.minutes, 40, "the saved draft is 40 minutes");
    const committed = JSON.stringify(store.snapshot());

    const reopened = await send(base, { path: "/time/time-1" });
    assert.equal(reopened.status, 200, "the saved 09:40 draft reopens");
    const refused = await withScriptlessPage(async (browser) => {
      await openScriptless(reopened.body, browser);
      const serialized = await serializeTimer(browser, "draft");
      assert.equal(serialized.action, "/time/time-1", "the timer editor posts to its own entry target");
      assert.equal(serialized.controls.endTime, "09:40", "the serialized form carries the saved end");
      const reply = await send(base, {
        method: "POST",
        path: serialized.action,
        form: { ...serialized.controls, endTime: "09:50", description: "Kept text" },
      });
      assert.equal(reply.status, 400, "an end after the saved end and current instant is refused");
      return reply;
    });
    const instruction = "Choose an end time at or before the saved end time and the current time.";
    assert.equal(alertText(new Page(refused.body)), instruction, "the single alert states the upper-bound instruction");
    const page = new Page(refused.body);
    const scope = editorScope(page, "timer");
    const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
    assert.deepEqual(
      page.descendants(alerts[0]).filter((element) => element.tag === "li").map((item) => visibleText(item)),
      [instruction],
      "the alert lists the instruction once",
    );
    const endTime = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-end-time"));
    const endDate = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-end-date"));
    assert.ok(endTime !== undefined && endDate !== undefined, "the timer editor renders its end controls");
    const check = controlReason(page, endTime!, "endTime");
    assert.equal(check.invalid, true, "the End time control is marked invalid");
    assert.equal(check.reason, instruction, "the End time control describes the instruction");
    assert.deepEqual(
      page.descendants(scope).filter((element) => attrOf(element, "data-field-error") === "endTime").map((element) => visibleText(element)),
      [instruction],
      "the inline End time reason appears once",
    );
    assert.equal(attrOf(endTime!, "aria-describedby"), attrOf(page.descendants(scope).find((element) => attrOf(element, "data-field-error") === "endTime")!, "id"), "the description resolves to the inline reason alone");
    const grouped = page.descendants(scope).filter((element) => attrOf(element, "data-field-errors") === "endTime");
    assert.equal(grouped.length, 1, "the reason is grouped under End time");
    const inline = page.descendants(grouped[0]).find((element) => attrOf(element, "data-field-error") === "endTime")!;
    assert.equal(visibleText(inline), instruction, "the inline reason sits in its grouping");
    assert.equal(groupedWith(page, grouped[0], endTime!, endDate!), true, "the reason shares the End time wrapper, not End date");
    const order = page.descendants(scope);
    assert.equal(order.indexOf(inline) < order.indexOf(endDate!), true, "the inline reason appears before End date");
    assert.equal(namedControl(page, scope, "description").value, "Kept text", "the submitted description is retained");
    assert.equal(attrOf(endTime!, "value"), "09:50", "the submitted end time is retained");
    assert.equal(namedControl(page, scope, "endDate").value, "2026-12-18", "the end date is retained");
    assert.equal(JSON.stringify(store.snapshot()), committed, "the refusal leaves the saved 09:40 draft unchanged");

    const retried = await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      const serialized = await serializeTimer(browser, "draft");
      assert.equal(serialized.controls.description, "Kept text", "the refused form resubmits its retained description");
      assert.equal(serialized.controls.endTime, "09:50");
      return await send(base, {
        method: "POST",
        path: serialized.action,
        form: { ...serialized.controls, endTime: "09:20" },
      });
    });
    assert.equal(retried.status, 303, "the corrected end is saved");
    assert.equal(retried.headers.location, "/time");
    const corrected = storedEntry(store, "time-1")!;
    assert.equal(corrected.id, "time-1", "the same draft is updated");
    assert.equal(corrected.minutes, 20, "the draft is 20 minutes from 09:00 to 09:20");
    assert.equal(corrected.description, "Kept text", "the retained description is saved");
    assert.equal(corrected.state, "draft");
    assert.equal(corrected.endedAt, localInstant(9, 20));
    assert.equal((store.snapshot().timeEntries ?? []).length, 1, "no second entry is created");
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

  it("D1: the phone placement groups the engagement instruction between Engagement and optional Project", async () => {
    const { base } = await startApp({ seed: seedRetainerSite });
    await withDetachedPage({ width: 390, theme: "light" }, async (browser) => {
      await browser.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const engagement = form.locator('[data-placement-select="engagement"]');
      const project = form.locator('[data-placement-select="project"]');
      const instruction = form.locator("[data-placement-prerequisite]");
      assert.equal(await engagement.inputValue(), "", "Engagement shows Choose an engagement");
      assert.equal(
        await engagement.locator("option:checked").innerText(),
        "Choose an engagement",
        "Engagement shows its empty choice",
      );
      assert.equal(await project.inputValue(), "", "Project starts Unassigned");
      assert.equal(await project.locator("option:checked").innerText(), "Unassigned", "Project shows Unassigned");
      const wanted = "Choose an engagement for Northwind Advisory.";
      const visibleInstruction = (await instruction.innerText()).replace(/\s+/g, " ").trim();
      assert.equal(visibleInstruction, wanted, "the instruction is shown once with the client name");
      const described = await engagement.evaluate((node) => {
        const tokens = (node.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((token) => token !== "");
        const doc = node.ownerDocument;
        return tokens
          .map((token) => doc.getElementById(token))
          .filter((one): one is HTMLElement => one !== null)
          .map((one) =>
            Array.from(one.querySelectorAll("[data-prereq-for],[data-prereq-empty]"))
              .filter((span) => !(span as HTMLElement).hidden && span.getClientRects().length > 0)
              .map((span) => (span as HTMLElement).innerText.replace(/\s+/g, " ").trim())
              .join(" "),
          )
          .join(" ");
      });
      assert.equal(described, wanted, "Engagement's accessible description is the visible instruction");
      const bounds = await form.evaluate((node) => {
        const root = node as HTMLFormElement;
        const eng = root.querySelector('[data-placement-select="engagement"]')!;
        const proj = root.querySelector('[data-placement-select="project"]')!;
        const prereq = root.querySelector("[data-placement-prerequisite]")!;
        const labelOf = (control: Element) => {
          const label = root.querySelector(`label[for="${control.id}"]`);
          return label === null ? NaN : label.getBoundingClientRect().top;
        };
        const r = (el: Element) => el.getBoundingClientRect();
        return {
          engBottom: r(eng).bottom,
          engLeft: r(eng).left,
          engRight: r(eng).right,
          projectLabelTop: labelOf(proj),
          projectLeft: r(proj).left,
          projectTop: r(proj).top,
          instrTop: r(prereq).top,
          instrBottom: r(prereq).bottom,
          instrLeft: r(prereq).left,
          instrRight: r(prereq).right,
          viewport: window.innerWidth,
        };
      });
      assert.ok(bounds.instrTop >= bounds.engBottom - 1, "the instruction sits directly beneath the Engagement selector");
      assert.ok(bounds.projectLabelTop >= bounds.instrBottom - 1, "the Project label follows the instruction");
      assert.ok(bounds.instrLeft >= -0.5 && bounds.instrRight <= bounds.viewport + 0.5, "the instruction fits within the phone viewport");
      assert.ok(
        bounds.instrTop - bounds.engBottom < bounds.projectLabelTop - bounds.instrBottom,
        "the instruction is closer to Engagement than to Project, so it reads as Engagement's helper",
      );
      assert.ok(bounds.projectLeft >= -0.5 && bounds.projectLeft < bounds.viewport, "Project stacks below on the phone");
    });
  });

  it("D2: the instruction returns beneath Engagement while Project stays on the right and Confirm entry saves the entry", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    const before = (store.snapshot().timeEntries ?? []).length;
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-editor][data-mode="manual"][action="/new/time-entry"]').first();
      const engagement = form.locator('[data-placement-select="engagement"]');
      const project = form.locator('[data-placement-select="project"]');
      const instruction = form.locator("[data-placement-prerequisite]");
      assert.equal(await instruction.isVisible(), true, "the fresh form shows the engagement instruction");
      await engagement.selectOption("engagement-1");
      assert.equal(await instruction.isVisible(), false, "choosing Spring Planning Review hides the instruction");
      await engagement.selectOption("");
      assert.equal(await instruction.isVisible(), true, "clearing Engagement restores the instruction");
      assert.equal(
        (await instruction.innerText()).replace(/\s+/g, " ").trim(),
        "Choose an engagement for Northwind Advisory.",
        "the restored instruction names the client",
      );
      const layout = await form.evaluate((node) => {
        const root = node as HTMLFormElement;
        const eng = root.querySelector('[data-placement-select="engagement"]')!;
        const proj = root.querySelector('[data-placement-select="project"]')!;
        const prereq = root.querySelector("[data-placement-prerequisite]")!;
        const r = (el: Element) => el.getBoundingClientRect();
        const placement = root.querySelector("[data-placement-group]")!;
        const controls = Array.from(placement.querySelectorAll("select, input, button"));
        const controlsBottom = controls.reduce((low, c) => Math.max(low, r(c).bottom), Number.NEGATIVE_INFINITY);
        return {
          engLeft: r(eng).left,
          engRight: r(eng).right,
          engBottom: r(eng).bottom,
          instrLeft: r(prereq).left,
          instrRight: r(prereq).right,
          instrTop: r(prereq).top,
          projectLeft: r(proj).left,
          controlsBottom,
          dateTop: root.querySelector('[data-field="date"]')!.getBoundingClientRect().top,
          minutesTop: root.querySelector('[data-field="minutes"]')!.getBoundingClientRect().top,
        };
      });
      assert.ok(layout.instrTop >= layout.engBottom - 1, "the instruction sits beneath the Engagement selector");
      assert.ok(layout.instrLeft >= layout.engLeft - 2 && layout.instrRight <= layout.engRight + 2, "the instruction stays within the Engagement column");
      assert.ok(layout.projectLeft > layout.instrRight, "Project stays beside Engagement on the right");
      assert.ok(layout.controlsBottom <= layout.dateTop, "placement precedes Date");
      assert.ok(layout.controlsBottom <= layout.minutesTop, "placement precedes Minutes");
      await engagement.selectOption("engagement-2");
      assert.equal(await instruction.isVisible(), false, "choosing Annual Advisory Retainer hides the instruction");
      await form.locator('[data-field="date"]').fill("2026-12-18");
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator('[data-field="kind"]').selectOption("prep");
      await form.locator('[data-field="type"]').selectOption("billable");
      await form.locator('[data-field="description"]').fill("Planning");
      assert.equal(await form.locator("[data-rate-input]").inputValue(), "", "the rate stays blank");
      assert.equal(await project.inputValue(), "", "Project stays Unassigned");
      await Promise.all([
        browser.waitForURL((url) => new URL(url).pathname === "/time", { timeout: 15000 }),
        form.locator('button[name="action"][value="confirm"]').click(),
      ]);
    });
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, before + 1, "one additional entry is stored");
    const saved = entries[entries.length - 1]!;
    assert.equal(saved.state, "confirmed", "the entry is confirmed");
    assert.equal(saved.engagementId, "engagement-2", "the entry belongs to Annual Advisory Retainer");
    assert.equal(saved.projectId, undefined, "the entry carries no project");
    assert.equal(saved.date, "2026-12-18", "the submitted date is stored");
    assert.equal(saved.minutes, 30, "the submitted minutes are stored");
    assert.equal(saved.kind, "prep", "the submitted kind is stored");
    assert.equal(saved.type, "billable", "the submitted type is stored");
    assert.equal(saved.description, "Planning", "the submitted description is stored");
  });

  /**
   * One stopped-timer draft `time-1` on the correction site: started at local
   * 09:00:00, optionally paused from 12:00:00 to 12:00:30, and stopped at the
   * given local end. The clock is left at the stop instant.
   */
  async function longStoppedTimer(
    endHour: number,
    endMinute: number,
    endSecond: number,
    pause: boolean,
    startSecond = 0,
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
    if (pause) {
      app.clock.set(localInstant(12, 0, 0));
      const paused = await send(app.base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
      assert.equal(paused.status, 303, "the timer pauses");
      app.clock.set(localInstant(12, 0, 30));
      const resumed = await send(app.base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
      assert.equal(resumed.status, 303, "the timer resumes");
    }
    app.clock.set(localInstant(endHour, endMinute, endSecond));
    const stopped = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, description: "Long session" },
    });
    assert.equal(stopped.status, 303, "the timer stops into a draft");
    return app;
  }

  /**
   * One independent app with the correction site and the overnight stopped-timer
   * draft `time-1`: started at local December 18 2026 23:00 and stopped at local
   * December 19 2026 01:00 with the description `Overnight session`. The clock is
   * left at local December 20 2026 09:00, so the saved end is the correction
   * window's upper bound and the start day and the limit day differ.
   */
  async function overnightStoppedTimer(): Promise<App> {
    const app = await startApp({ seed: seedCorrectionSite });
    app.clock.set(new Date(2026, 11, 18, 23, 0, 0).toISOString());
    const started = await send(app.base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", startedAt: "" },
    });
    assert.equal(started.status, 303, "the overnight timer starts");
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set(new Date(2026, 11, 19, 1, 0, 0).toISOString());
    const stopped = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, description: "Overnight session" },
    });
    assert.equal(stopped.status, 303, "the overnight timer stops into a draft");
    const draft = storedEntry(app.store, "time-1")!;
    assert.equal(draft.state, "draft", "the stopped timer is a draft");
    assert.equal(draft.source, "timer");
    assert.equal(draft.startedAt, new Date(2026, 11, 18, 23, 0, 0).toISOString());
    assert.equal(draft.endedAt, new Date(2026, 11, 19, 1, 0, 0).toISOString());
    assert.equal(draft.minutes, 120);
    app.clock.set(new Date(2026, 11, 20, 9, 0, 0).toISOString());
    return app;
  }

  /** What the browser's own End date control exposes inside one timer scope. */
  interface EndDateReading {
    readonly value: string;
    readonly min: string;
    readonly max: string;
    readonly valid: boolean;
    readonly underflow: boolean;
    readonly overflow: boolean;
    readonly timeMin: string;
    readonly timeMax: string;
  }

  /** Read the native End date and End time bounds of one editor scope. */
  async function readEndWindow(page: BrowserPage, scope: string): Promise<EndDateReading> {
    return await page.locator(scope).first().evaluate((node) => {
      const root = node as HTMLElement;
      const date = root.querySelector("[data-end-date]") as HTMLInputElement;
      const time = root.querySelector("[data-end-time]") as HTMLInputElement;
      return {
        value: date.value,
        min: date.min,
        max: date.max,
        valid: date.checkValidity(),
        underflow: date.validity.rangeUnderflow,
        overflow: date.validity.rangeOverflow,
        timeMin: time.min,
        timeMax: time.max,
      };
    });
  }

  it("D1: an uninterrupted 12-hour, 30-second draft shows 720 min and the visible warning on /time/time-1", async () => {
    const { store, base } = await longStoppedTimer(21, 0, 30, false);
    assert.equal(storedEntry(store, "time-1")!.minutes, 720, "the stopped draft saves 720 whole minutes");
    let readWarning = "";
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const seen = await readTimer(page);
      assert.equal(seen.previewMinutes, "720 min", "the displayed minutes are 720");
      assert.equal(seen.warningHidden, false, "the warning is shown after initialization");
      const warning = page.locator("[data-timer-warning]");
      assert.equal(await warning.isVisible(), true, "the warning is visible in the browser");
      readWarning = (await warning.locator("[data-timer-warning-text]").innerText()).trim();
    });
    assert.equal(readWarning, "Timer ran over 12 hours. Check the end time before confirming.");
  });

  it("D2: a paused 12-hour, 30-second draft shows 720 min with the warning hidden on /time/time-1", async () => {
    const { store, base } = await longStoppedTimer(21, 0, 30, true);
    assert.equal(storedEntry(store, "time-1")!.minutes, 720, "the paused draft saves 720 whole minutes");
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const seen = await readTimer(page);
      assert.equal(seen.previewMinutes, "720 min", "the displayed minutes are 720");
      assert.equal(seen.warningHidden, true, "the warning is hidden for exactly twelve active hours");
      assert.equal(await page.locator("[data-timer-warning]").isVisible(), false, "the warning is not visible in the browser");
    });
  });

  it("D3: a changed end previews elapsed milliseconds before flooring and keeping the strict threshold", async () => {
    const { store, base } = await longStoppedTimer(21, 2, 0, false, 30);
    assert.equal(storedEntry(store, "time-1")!.minutes, 721, "the interrupted-free 12 h 01 m 30 s session saves 721 minutes after flooring");
    await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const initial = await readTimer(page);
      assert.equal(initial.previewMinutes, "721 min", "the saved session previews its 721 minutes");
      assert.equal(initial.warningHidden, false, "the saved over-12-hour decision is visible");
      assert.equal(initial.noteHidden, true, "the saved end carries no correction note");
      await page.locator("[data-end-time]").fill("21:01");
      await page.locator("[data-end-time]").dispatchEvent("input");
      const longer = await readTimer(page);
      assert.equal(longer.previewMinutes, "720 min", "12 h 00 m 30 s previews 720 whole minutes");
      assert.equal(longer.minutes, "720", "the derived value is floored");
      assert.equal(longer.minutesDisabled, true, "the derived Minutes control is disabled");
      assert.equal(longer.warningHidden, false, "the warning is visible above 43,200,000 elapsed milliseconds");
      assert.equal(longer.noteHidden, false, "the correction note explains the derived minutes");
      assert.equal(
        (await page.locator("[data-timer-warning-text]").innerText()).trim(),
        "Timer ran over 12 hours. Check the end time before confirming.",
      );
      await page.locator("[data-end-time]").fill("21:00");
      await page.locator("[data-end-time]").dispatchEvent("input");
      const shorter = await readTimer(page);
      assert.equal(shorter.previewMinutes, "719 min", "12 h 00 m - 30 s previews 719 whole minutes");
      assert.equal(shorter.warningHidden, true, "the warning is hidden at 719 minutes");
      assert.equal(await page.locator("[data-timer-warning]").isVisible(), false);
      await page.locator("[data-end-time]").fill("21:02");
      await page.locator("[data-end-time]").dispatchEvent("input");
      const restored = await readTimer(page);
      assert.equal(restored.previewMinutes, "721 min", "restoring the saved end restores the saved preview");
      assert.equal(restored.minutes, "721", "restoring the saved end restores the saved Minutes");
      assert.equal(restored.minutesDisabled, false, "the saved Minutes control is editable again");
      assert.equal(restored.noteHidden, true, "the correction note hides on the saved end");
      assert.equal(restored.warningHidden, false, "restoring the saved end restores the saved warning decision");
    });
  });

  it("shows the snapshot's saved warning decision in the compact review at /time#time-1", async () => {
    const over = await longStoppedTimer(21, 0, 30, false);
    const exact = await longStoppedTimer(21, 0, 30, true);
    const readCompact = async (app: App) =>
      await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
        await openLive(page, app.base, "/time");
        await page.locator('[data-draft-review="time-1"]').click();
        const scope = page.locator("#time-1");
        return {
          hash: new URL(page.url()).hash,
          minutes: await scope.locator('[data-field="minutes"]').inputValue(),
          warningVisible: await scope.locator("[data-timer-warning]").isVisible(),
          warningText: (await scope.locator("[data-timer-warning-text]").innerText()).trim(),
        };
      });
    const shown = await readCompact(over);
    assert.equal(shown.hash, "#time-1", "the compact review opens the entry's own fragment");
    assert.equal(shown.minutes, "720", "the compact review shows the saved 720 minutes");
    assert.equal(shown.warningVisible, true, "the over-12-hour warning is visible in the compact review");
    assert.equal(shown.warningText, "Timer ran over 12 hours. Check the end time before confirming.");
    const hidden = await readCompact(exact);
    assert.equal(hidden.minutes, "720");
    assert.equal(hidden.warningVisible, false, "the paused exact twelve-hour draft hides the warning in the compact review");
    void over.store;
    void exact.store;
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

  it("D1: previews an end equal to the saved start as one minute and confirms it", async () => {
    const { store, base } = await stoppedTimerWithStart(0);
    const edited = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator("[data-end-time]").fill("09:00");
      const changed = await readTimer(page);
      const serialized = await serializeTimer(page, "confirmed");
      return { changed, serialized };
    });
    assert.equal(edited.changed.endTime, "09:00");
    assert.equal(edited.changed.minutesDisabled, true, "derived Minutes is excluded while the end matches the start");
    assert.equal(edited.changed.minutes, "1", "an end equal to the start derives the one-minute minimum");
    assert.equal(edited.changed.previewMinutes, "1 min");
    assert.equal(edited.changed.previewHours, "0.25 h");
    assert.equal(edited.changed.previewAmount, "$25.00");
    assert.equal(edited.changed.noteHidden, false, "the correction note explains the derived minutes");
    assert.equal(edited.changed.warningHidden, true, "one minute does not show the over-12-hour warning");
    assert.equal(edited.serialized.action, "/time/time-1");
    assert.equal(edited.serialized.controls.state, "confirmed");
    assert.equal(edited.serialized.controls.minutes, undefined, "disabled Minutes is not submitted");
    assert.equal(edited.serialized.controls.endTime, "09:00");
    assert.equal(edited.serialized.controls.endDate, "2026-12-18");

    const reply = await send(base, {
      method: "POST",
      path: edited.serialized.action,
      form: edited.serialized.controls,
    });
    assert.equal(reply.status, 303, "an end equal to the saved start is accepted");
    assert.equal(reply.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.minutes, 1, "the stored entry records the one-minute minimum");
    assert.equal(saved.endedAt, saved.startedAt, "the confirmed end equals the saved start");
    assert.equal(saved.endedAt, localInstant(9, 0, 0));
  });

  it("D1: keeps an end before a delayed saved start invalid without deriving minutes", async () => {
    const { store, base } = await stoppedTimerWithStart(30);
    const before = JSON.stringify(storedEntry(store, "time-1"));
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator("[data-end-time]").fill("09:00");
      return await readTimer(page);
    });
    assert.equal(seen.endTime, "09:00");
    assert.equal(seen.minutesDisabled, true, "an invalid changed end disables Minutes");
    assert.equal(seen.minutes, "", "an end before the saved start derives no minutes");
    assert.equal(seen.previewMinutes, "—");
    assert.equal(seen.previewHours, "—");
    assert.equal(seen.previewAmount, "—");
    assert.equal(seen.noteHidden, false);
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the invalid preview writes nothing");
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

  it("D2: bounds the overnight End date control to its correction window and keeps both boundary days valid", async () => {
    const { store, base } = await overnightStoppedTimer();
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      const initial = await readEndWindow(page, 'form[data-time-editor][data-mode="timer"]');
      await form.locator("[data-end-date]").fill("2026-12-18");
      const startDay = await readEndWindow(page, 'form[data-time-editor][data-mode="timer"]');
      await form.locator("[data-end-date]").fill("2026-12-19");
      const endDay = await readEndWindow(page, 'form[data-time-editor][data-mode="timer"]');
      return { initial, startDay, endDay };
    });
    assert.equal(seen.initial.value, "2026-12-19", "the control opens on the saved end day");
    assert.equal(seen.initial.min, "2026-12-18", "the start day is the inclusive End date minimum");
    assert.equal(seen.initial.max, "2026-12-19", "the saved end day is the inclusive End date maximum");
    assert.equal(seen.initial.valid, true, "the saved end day inside the window is valid");
    assert.equal(seen.initial.timeMin, "00:00", "an end on the limit day may use any time");
    assert.equal(seen.initial.timeMax, "01:00", "the limit day stops the End time at the saved end minute");
    assert.equal(seen.startDay.value, "2026-12-18");
    assert.equal(seen.startDay.valid, true, "the start day boundary is valid");
    assert.equal(seen.startDay.underflow, false);
    assert.equal(seen.startDay.overflow, false);
    assert.equal(seen.startDay.timeMin, "23:00", "the start day stops the End time at the start minute");
    assert.equal(seen.startDay.timeMax, "23:59", "the start day is not the limit day");
    assert.equal(seen.endDay.value, "2026-12-19");
    assert.equal(seen.endDay.valid, true, "the end day boundary is valid");
    assert.equal(seen.endDay.timeMax, "01:00", "returning to the limit day restores its End time maximum");
    assert.equal(storedEntry(store, "time-1")!.endedAt, new Date(2026, 11, 19, 1, 0, 0).toISOString());
  });

  it("D3: refuses out-of-window End dates natively and recovers on a permitted day", async () => {
    const { store, base } = await overnightStoppedTimer();
    const before = JSON.stringify(storedEntry(store, "time-1"));
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      const scope = 'form[data-time-editor][data-mode="timer"]';
      await form.locator("[data-end-date]").fill("2026-12-17");
      const early = await readEndWindow(page, scope);
      await form.locator("[data-end-date]").fill("2026-12-20");
      const late = await readEndWindow(page, scope);
      await form.locator("[data-end-date]").fill("2026-12-19");
      const restored = await readEndWindow(page, scope);
      return { early, late, restored };
    });
    assert.equal(seen.early.value, "2026-12-17", "the submitted early day stays displayed");
    assert.equal(seen.early.valid, false, "a day before the start is invalid");
    assert.equal(seen.early.underflow, true, "a day before the start fails with range underflow");
    assert.equal(seen.early.overflow, false);
    assert.equal(seen.late.value, "2026-12-20", "the submitted late day stays displayed");
    assert.equal(seen.late.valid, false, "a day after the limit is invalid");
    assert.equal(seen.late.overflow, true, "a day after the limit fails with range overflow");
    assert.equal(seen.late.underflow, false);
    assert.equal(seen.restored.value, "2026-12-19");
    assert.equal(seen.restored.valid, true, "returning to the permitted day restores validity");
    assert.equal(seen.restored.underflow, false);
    assert.equal(seen.restored.overflow, false);
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the native bounds write nothing");
  });

  it("D2/D3: bounds a same-day End date to one day and keeps that day valid", async () => {
    const { base } = await stoppedTimerWithStart(0);
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const form = page.locator('form[data-time-editor][data-mode="timer"]').first();
      const scope = 'form[data-time-editor][data-mode="timer"]';
      const initial = await readEndWindow(page, scope);
      await form.locator("[data-end-date]").fill("2026-12-19");
      const nextDay = await readEndWindow(page, scope);
      await form.locator("[data-end-date]").fill("2026-12-17");
      const priorDay = await readEndWindow(page, scope);
      await form.locator("[data-end-date]").fill("2026-12-18");
      const sameDay = await readEndWindow(page, scope);
      return { initial, nextDay, priorDay, sameDay };
    });
    assert.equal(seen.initial.min, "2026-12-18", "the start day is the minimum");
    assert.equal(seen.initial.max, "2026-12-18", "a same-day window bounds the maximum to that day too");
    assert.equal(seen.initial.valid, true);
    assert.equal(seen.nextDay.valid, false, "the day after a same-day window is invalid");
    assert.equal(seen.nextDay.overflow, true);
    assert.equal(seen.priorDay.valid, false, "the day before a same-day window is invalid");
    assert.equal(seen.priorDay.underflow, true);
    assert.equal(seen.sameDay.valid, true, "the one permitted day is valid");
    assert.equal(seen.sameDay.timeMin, "09:00", "the same-day End time starts at the saved start minute");
    assert.equal(seen.sameDay.timeMax, "10:00", "the same-day End time stops at the saved end minute");
  });

  it("D2: the earlier rendering clock lowers the overnight End date maximum to the current day", async () => {
    const { store, base, clock } = await overnightStoppedTimer();
    clock.set(new Date(2026, 11, 18, 23, 30, 0).toISOString());
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time/time-1");
      const scope = 'form[data-time-editor][data-mode="timer"]';
      const initial = await readEndWindow(page, scope);
      const form = page.locator(scope).first();
      await form.locator("[data-end-date]").fill("2026-12-19");
      const laterDay = await readEndWindow(page, scope);
      return { initial, laterDay };
    });
    assert.equal(seen.initial.min, "2026-12-18");
    assert.equal(seen.initial.max, "2026-12-18", "the earlier of the saved end and now bounds the End date maximum");
    assert.equal(seen.initial.value, "2026-12-19", "the saved end day stays displayed as stored");
    assert.equal(seen.laterDay.valid, false, "the stored end day now lies beyond the correction window");
    assert.equal(seen.laterDay.overflow, true);
    assert.equal(storedEntry(store, "time-1")!.endedAt, new Date(2026, 11, 19, 1, 0, 0).toISOString());
  });

  it("D2: the compact review of the overnight draft carries the same End date bounds", async () => {
    const { base } = await overnightStoppedTimer();
    const seen = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await openLive(page, base, "/time");
      await page.locator('[data-draft-review="time-1"]').click();
      const scope = "#time-1";
      const initial = await readEndWindow(page, scope);
      const date = page.locator(scope).first().locator("[data-end-date]");
      await date.fill("2026-12-17");
      const early = await readEndWindow(page, scope);
      await date.fill("2026-12-20");
      const late = await readEndWindow(page, scope);
      await date.fill("2026-12-19");
      const restored = await readEndWindow(page, scope);
      return { initial, early, late, restored };
    });
    assert.equal(seen.initial.min, "2026-12-18");
    assert.equal(seen.initial.max, "2026-12-19");
    assert.equal(seen.initial.valid, true, "the compact review's End date opens valid");
    assert.equal(seen.early.underflow, true, "the compact review refuses a day before the start");
    assert.equal(seen.late.overflow, true, "the compact review refuses a day after the limit");
    assert.equal(seen.restored.valid, true, "the compact review recovers on a permitted day");
  });

  it("D2: replays a refused out-of-window End date with its bounds kept and confirms a valid retry", async () => {
    const { store, base } = await overnightStoppedTimer();
    const before = JSON.stringify(storedEntry(store, "time-1"));
    const refused = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: {
        id: "time-1",
        endDate: "2026-12-20",
        endTime: "01:00",
        description: "Overnight session",
        state: "confirmed",
      },
    });
    assert.equal(refused.status, 400, "an end after the correction window is refused");
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "the refused end leaves the draft unchanged");
    const replayed = await withDetachedPage({ width: 1366, theme: "light" }, async (page) => {
      await page.route(`${base}/**`, async (route) => {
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
      await page.goto(`${base}/time/time-1`, { waitUntil: "load" });
      const scope = 'form[data-time-editor][data-mode="timer"]';
      const initial = await readEndWindow(page, scope);
      const shown = await readTimer(page);
      const form = page.locator(scope).first();
      await form.locator("[data-end-date]").fill("2026-12-19");
      await form.locator("[data-end-time]").fill("00:30");
      const corrected = await readTimer(page);
      const retry = await readEndWindow(page, scope);
      const serialized = await serializeTimer(page, "confirmed");
      return { initial, shown, corrected, retry, serialized };
    });
    assert.equal(replayed.initial.value, "2026-12-20", "the submitted out-of-window date survives the refusal");
    assert.equal(replayed.initial.min, "2026-12-18", "the replayed End date keeps its minimum");
    assert.equal(replayed.initial.max, "2026-12-19", "the replayed End date keeps its maximum");
    assert.equal(replayed.initial.valid, false, "the replayed out-of-window date is natively invalid");
    assert.equal(replayed.initial.overflow, true);
    assert.equal(replayed.shown.endTime, "01:00", "the submitted end time survives too");
    assert.equal(replayed.shown.previewMinutes, "—", "the refused end previews no duration");
    assert.equal(replayed.shown.minutesDisabled, true, "the refused end disables Minutes");
    assert.equal(JSON.stringify(storedEntry(store, "time-1")), before, "opening the replay writes nothing");
    assert.equal(replayed.retry.valid, true, "the corrected date inside the window is valid");
    assert.equal(replayed.corrected.previewMinutes, "90 min", "the corrected overnight end previews its duration");
    assert.equal(replayed.corrected.previewHours, "1.5 h");
    assert.equal(replayed.corrected.previewAmount, "$150.00");
    assert.equal(replayed.serialized.controls.endDate, "2026-12-19");
    assert.equal(replayed.serialized.controls.endTime, "00:30");
    assert.equal(replayed.serialized.controls.minutes, undefined, "disabled Minutes is not submitted");
    const retried = await send(base, {
      method: "POST",
      path: replayed.serialized.action,
      form: replayed.serialized.controls,
    });
    assert.equal(retried.status, 303, "a valid retry inside the window saves");
    assert.equal(retried.headers.location, "/time");
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.state, "confirmed");
    assert.equal(saved.minutes, 90);
    assert.equal(saved.endedAt, new Date(2026, 11, 19, 0, 30, 0).toISOString());
  });

  it("D1: the /time Start timer explains the Survey client rate, follows Build, and a refused ambiguous start replays its correction form", async () => {
    const { store, base, clock } = await startApp({ seed: seedBirchSite });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, base, "/time");
      await browser.locator('[data-start-timer-trigger="time"]').click();
      const dialog = browser.locator("#time-start");
      assert.equal(await dialog.isVisible(), true, "the ledger Start timer trigger opens the dialog");
      const rate = dialog.locator("[data-timer-rate]");
      await dialog.locator('[data-placement-select="client"]').selectOption("client-1");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal((await rate.innerText()).replace(/\s+/gu, " ").trim(), "Client rate $120.00 per hour");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      assert.equal((await rate.innerText()).replace(/\s+/gu, " ").trim(), "Engagement rate $80.00 per hour");
      await dialog.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      await dialog.locator('[data-field="note"]').fill("Survey visit");
      const fields = await dialog.locator("form").evaluate((form) =>
        Array.from(new FormData(form as HTMLFormElement).keys()).sort(),
      );
      assert.deepEqual(fields, ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"]);
      await dialog.locator('[data-start-cancel]').click();
    });

    // A refused ambiguous timer start replays the shared correction form with
    // the same timer rate inset, the preserved note, kind and identity.
    const refused = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { clientId: "client-1", engagementId: "", projectId: "", kind: "prep", note: "Survey visit", startedAt: "" },
    });
    assert.equal(refused.status, 400, "an ambiguous client is refused");
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/time") {
          await route.fulfill({ status: refused.status, headers: { ...refused.headers }, body: refused.body });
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
      await browser.goto(`${base}/time`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-error-form="timer-start"]').first();
      assert.equal(await form.locator('[data-field="note"]').inputValue(), "Survey visit", "the note is preserved");
      assert.equal(await form.locator('[data-field="kind"]').inputValue(), "prep", "the kind is preserved");
      assert.equal(await form.locator('input[name="startedAt"]').inputValue(), "", "the identity is preserved");
      assert.match((await form.locator("[data-placement-prerequisite]").innerText()).trim(), /Choose an engagement for Birch Studio\.$/u);
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-1");
      assert.equal(
        (await form.locator("[data-timer-rate]").innerText()).replace(/\s+/gu, " ").trim(),
        "Client rate $120.00 per hour",
        "the correction form explains the compatible rate after the selection",
      );
      const values = await form.evaluate((node) => {
        const data = new FormData(node as HTMLFormElement);
        const out: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") out[name] = value;
        return { action: (node as HTMLFormElement).getAttribute("action") ?? "", out };
      });
      assert.equal(values.action, "/time/timer/start");
      const retried = await send(base, { method: "POST", path: values.action, form: values.out });
      assert.equal(retried.status, 303, "the corrected start succeeds");
      assert.equal(store.snapshot().runningTimer!.engagementId, "engagement-1");
      assert.equal(store.snapshot().runningTimer!.startedAt, clock.now().toISOString());
    });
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

  it("D1: saves a description-only edit of an inherited manual entry and reopens it inherited", async () => {
    const app = await startApp({
      seed: async (store) => {
        await seedRetainerSite(store);
        await store.createTimeEntry({
          clientId: "client-1",
          engagementId: "engagement-2",
          date: "2026-12-18",
          minutes: 30,
          kind: "prep",
          type: "billable",
          description: "Annual planning",
          state: "confirmed",
        });
      },
    });
    const opened = await send(app.base, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const page = new Page(opened.body);
    const scope = editorScope(page, "review");
    const rate = page.descendants(scope).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(rate, "value"), "", "an inherited manual entry opens with an empty rate");
    const hasAttr = (element: PageElement, name: string) => element.attrs.some((e) => e.name === name);
    const source = page.descendants(scope).find((element) => hasAttr(element, "data-rate-source"));
    assert.ok(source !== undefined, "the source inset is shown");
    assert.match(visibleText(source), /Engagement rate · \$200\.00 per hour/u);
    assert.match(visibleText(source), /Annual Advisory Retainer/u);
    const amount = page.descendants(scope).find((element) => hasAttr(element, "data-preview-amount"));
    assert.ok(amount !== undefined, "the amount readout is shown");
    assert.equal(visibleText(amount), "$100.00", "the historical charge stays visible on opening");
    assert.equal(page.descendants(scope).some((e) => e.attrs.some((a) => a.name === "data-rate-reset")), false, "a saved manual editor carries no saved-rate Reset");

    const scriptless = await withScriptlessPage(async (browser) => {
      assert.equal(await browser.setContent(opened.body).then(() => true), true);
      const form = browser.locator('form[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      assert.equal(await form.locator('[data-field="rate"]').inputValue(), "", "the rate stays empty");
      assert.match(await form.locator("[data-rate-source]").innerText(), /Engagement rate · \$200\.00 per hour/u);
      assert.match(await form.locator("[data-rate-source]").innerText(), /Annual Advisory Retainer/u);
      assert.equal(await form.locator("[data-preview-amount]").innerText(), "$100.00");
      await form.locator('[data-field="description"]').fill("Annual description");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const data = new FormData(formElement, formElement.querySelector('button[type="submit"]') as HTMLButtonElement);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
      return controls;
    });

    const saved = await send(app.base, { method: "POST", path: scriptless.action, form: scriptless.fields });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const raw = JSON.parse(readFileSync(join(app.directory, "workspace.json"), "utf8")) as {
      timeEntries: { id: string; description: string; rate?: unknown }[];
    };
    const durable = raw.timeEntries.find((entry) => entry.id === "time-1")!;
    assert.equal(durable.description, "Annual description");
    assert.equal("rate" in durable, false, "an inherited manual save leaves the explicit rate absent");

    await app.server.close();
    await app.store.close();
    const reopened = await startApp({ directory: app.directory, clock: app.clock });
    const after = await send(reopened.base, { path: "/time/time-1" });
    assert.equal(after.status, 200);
    const again = editorScope(new Page(after.body), "review");
    assert.equal(attrOf(again, "value"), "");
    assert.match(after.body, /Annual description/u);
    const againPage = new Page(after.body);
    const againRate = againPage.descendants(again).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(againRate, "value"), "", "the reopened entry stays inherited");
  });

  it("D2: refuses a cleared rate with zero minutes and retries the cleared override at 30 minutes", async () => {
    const app = await startApp({
      seed: async (store) => {
        await seedRetainerSite(store);
        await store.createTimeEntry({
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: 30,
          kind: "prep",
          type: "billable",
          description: "Spring review",
          state: "confirmed",
          rate: 80,
        });
      },
    });
    const opened = await send(app.base, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const started = await withScriptlessPage(async (browser) => {
      await browser.setContent(opened.body);
      const form = browser.locator('form[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      assert.equal(await form.locator('[data-field="rate"]').inputValue(), "80", "the saved override opens in the field");
      await form.locator('[data-field="rate"]').fill("");
      await form.locator('[data-field="minutes"]').fill("0");
      return await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const data = new FormData(formElement, formElement.querySelector('button[type="submit"]') as HTMLButtonElement);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
    });
    const before = JSON.stringify(storedEntry(app.store, "time-1"));
    const refused = await send(app.base, { method: "POST", path: started.action, form: started.fields });
    assert.equal(refused.status, 400, "zero minutes is refused");
    assert.equal(JSON.stringify(storedEntry(app.store, "time-1")), before, "the refusal keeps the override at 80");
    const refusal = new Page(refused.body);
    const scope = editorScope(refusal, "review");
    const rateAfter = refusal.descendants(scope).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(rateAfter, "value"), "", "the cleared rate is still shown in the refusal");

    const retried = await withScriptlessPage(async (browser) => {
      await browser.setContent(refused.body);
      const form = browser.locator('form[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      await form.locator('[data-field="minutes"]').fill("30");
      return await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const data = new FormData(formElement, formElement.querySelector('button[type="submit"]') as HTMLButtonElement);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
    });
    const saved = await send(app.base, { method: "POST", path: retried.action, form: retried.fields });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.location, "/time");
    const raw = JSON.parse(readFileSync(join(app.directory, "workspace.json"), "utf8")) as {
      timeEntries: { id: string; rate?: unknown; inheritedRate?: unknown }[];
    };
    const durable = raw.timeEntries.find((entry) => entry.id === "time-1")!;
    assert.equal("rate" in durable, false, "the override is removed");
    assert.equal(durable.inheritedRate, 100, "the inherited basis takes the engagement price");

    await app.server.close();
    await app.store.close();
    const reopened = await startApp({ directory: app.directory, clock: app.clock });
    const after = await send(reopened.base, { path: "/time/time-1" });
    assert.equal(after.status, 200);
    const page = new Page(after.body);
    const again = editorScope(page, "review");
    assert.equal(attrOf(page.descendants(again).find((e) => attrOf(e, "data-field") === "rate"), "value"), "");
    const source = page.descendants(again).find((element) => element.attrs.some((e) => e.name === "data-rate-source"));
    assert.match(visibleText(source), /Engagement rate · \$100\.00 per hour/u);
    assert.match(visibleText(source), /Spring Planning Review/u);
    const amount = page.descendants(again).find((element) => element.attrs.some((e) => e.name === "data-preview-amount"));
    assert.equal(visibleText(amount), "$50.00", "the reopened entry shows the inherited $50 charge");
  });

  it("D1/D2: opens an inherited Birch Studio Survey entry at its $120 historical charge after the client rises to 130, keeps omitted rates, and stores a cleared override as inherited 130", async () => {
    const app = await startApp({
      seed: async (store) => {
        await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
        await store.createEngagement({ clientId: "client-1", name: "Survey" });
        await store.createTimeEntry({
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: 60,
          kind: "research",
          type: "billable",
          description: "Survey analysis",
          state: "confirmed",
          source: "manual",
        });
        await store.createTimeEntry({
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: 60,
          kind: "research",
          type: "billable",
          description: "Survey follow-up",
          state: "confirmed",
          source: "manual",
          rate: 65,
        });
      },
    });
    await app.store.updateClient("client-1", { hourlyRate: 130 });
    const opened = await send(app.base, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const page = new Page(opened.body);
    const scope = editorScope(page, "review");
    const rate = page.descendants(scope).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(rate, "value"), "", "an inherited manual entry opens with a blank rate box");
    const hasAttr = (element: PageElement, name: string) => element.attrs.some((e) => e.name === name);
    const source = page.descendants(scope).find((element) => hasAttr(element, "data-rate-source"));
    assert.ok(source !== undefined, "the source inset is shown");
    assert.match(visibleText(source), /Client rate · \$130\.00 per hour/u, "the current client price is named");
    assert.match(visibleText(source), /Birch Studio/u, "the owner of the current price is named");
    const amount = page.descendants(scope).find((element) => hasAttr(element, "data-preview-amount"));
    assert.equal(visibleText(amount), "$120.00", "the historical charge stays visible on opening");

    // Scriptless submission that omits the rate keeps the stored pricing.
    const omitted = await withScriptlessPage(async (browser) => {
      await browser.setContent(opened.body);
      const form = browser.locator('form[data-time-editor][data-mode="review"][data-saved-manual="true"]').first();
      await form.locator('[data-field="description"]').fill("Survey analysis edited");
      return await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const data = new FormData(formElement, formElement.querySelector('button[type="submit"]') as HTMLButtonElement);
        data.delete("rate");
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return { action: formElement.getAttribute("action") ?? "", fields };
      });
    });
    assert.equal(omitted.fields.rate, undefined, "the omitted rate control is absent");
    const omittedSave = await send(app.base, { method: "POST", path: omitted.action, form: omitted.fields });
    assert.equal(omittedSave.status, 303);
    const rawAfterOmitted = JSON.parse(readFileSync(join(app.directory, "workspace.json"), "utf8")) as {
      timeEntries: { id: string; description: string; rate?: unknown; inheritedRate?: unknown }[];
    };
    const durableInherited = rawAfterOmitted.timeEntries.find((entry) => entry.id === "time-1")!;
    assert.equal(durableInherited.description, "Survey analysis edited");
    assert.equal("rate" in durableInherited, false, "an omitted rate leaves the inherited record without an explicit rate");
    assert.equal(durableInherited.inheritedRate, 120, "the stored historical basis stays at 120");

    // Reloading still shows the $120 historical amount.
    const reloaded = new Page((await send(app.base, { path: "/time/time-1" })).body);
    const reloadedAmount = reloaded.descendants(editorScope(reloaded, "review")).find((element) => hasAttr(element, "data-preview-amount"));
    assert.equal(visibleText(reloadedAmount), "$120.00", "the reloaded page keeps the historical charge");

    // The explicit 65 opens literally and previews its own charge.
    const explicitOpened = await send(app.base, { path: "/time/time-2" });
    const explicit = new Page(explicitOpened.body);
    const explicitScope = editorScope(explicit, "review");
    assert.equal(attrOf(explicit.descendants(explicitScope).find((element) => attrOf(element, "data-field") === "rate"), "value"), "65");
    assert.equal(
      visibleText(explicit.descendants(explicitScope).find((element) => hasAttr(element, "data-preview-amount"))),
      "$65.00",
    );
    assert.match(visibleText(explicit.descendants(explicitScope).find((element) => hasAttr(element, "data-rate-source"))), /Client rate · \$130\.00 per hour/u);

    // Clearing the rate in an invalid retry keeps the submitted blank and previews the current client price.
    const invalid = await send(app.base, {
      method: "POST",
      path: "/time/time-2",
      form: { id: "time-2", rate: "abc", minutes: "60", description: "Survey follow-up" },
    });
    assert.equal(invalid.status, 400, "invalid rate text is refused");
    const refusedPage = new Page(invalid.body);
    const refusedScope = editorScope(refusedPage, "review");
    assert.equal(
      attrOf(refusedPage.descendants(refusedScope).find((element) => attrOf(element, "data-field") === "rate"), "value"),
      "abc",
      "the invalid text is preserved",
    );
    const refusedSource = refusedPage.descendants(refusedScope).find((element) => hasAttr(element, "data-rate-source"));
    assert.ok(refusedSource !== undefined);
    assert.match(visibleText(refusedSource), /Client rate · \$130\.00 per hour/u);
    const refusedAmount = refusedPage.descendants(refusedScope).find((element) => hasAttr(element, "data-preview-amount"))!;
    assert.equal(visibleText(refusedAmount), "\u2014", "invalid rate text withholds the amount rather than showing a stale or unpriced readout");
    assert.notEqual(attrOf(refusedAmount, "data-state"), "priced", "the readout is not a priced amount");

    const cleared = await send(app.base, {
      method: "POST",
      path: "/time/time-2",
      form: { id: "time-2", rate: "", minutes: "60", description: "Survey follow-up", state: "confirmed" },
    });
    assert.equal(cleared.status, 303);
    assert.equal(cleared.headers.location, "/time");
    const raw = JSON.parse(readFileSync(join(app.directory, "workspace.json"), "utf8")) as {
      timeEntries: { id: string; rate?: unknown; inheritedRate?: unknown }[];
    };
    const durable = raw.timeEntries.find((entry) => entry.id === "time-2")!;
    assert.equal("rate" in durable, false, "the explicit rate is removed");
    assert.equal(durable.inheritedRate, 130, "the inherited basis is the current client price of 130");
    const projected = storedEntry(app.store, "time-2")!;
    assert.equal(projected.rate, 130, "the projected entry prices at 130");
    assert.equal(projected.amount, 130);
    assert.equal(projected.rateInherited, true);

    await app.server.close();
    await app.store.close();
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
        clientId: "client-1",
        engagementId: "engagement-1",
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
      "Enter an invoice description to confirm this entry.",
      "the accessible description resolves to the visible nonblank reason",
    );
    const minutes = page
      .descendants(scope)
      .find((element) => attrOf(element, "data-field") === "minutes");
    assert.equal(attrOf(minutes, "value"), "30", "Minutes stays 30");
    assert.match(
      alertText(page),
      /Enter an invoice description to confirm this entry\./,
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
      "Choose a valid calendar date.",
      "the accessible description resolves to the visible real-calendar-date reason",
    );
    const description = page
      .descendants(scope)
      .find((element) => attrOf(element, "data-field") === "description");
    assert.equal(attrOf(description, "value"), "Keep this", "the supplied description is retained");
    assert.match(alertText(page), /Choose a valid calendar date\./);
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
    assert.equal(saved.rate, 80, "the submitted rate text is preserved as the entry's own price");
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
        await seeded.createProject({ engagementId: "engagement-1", name: "Launch" });
      },
    });
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-2",
        engagementId: "engagement-2",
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
      await form.locator('[data-placement-select="project"]').selectOption("project-1");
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

    assert.deepEqual(initialized.selectedChain, ["South", "Support", "Unassigned"], "the submitted placement is restored without inventing a project");
    assert.equal(initialized.reviewSelectable, true, "every visible project stays selectable for an independent change");
    assert.equal(initialized.controls.clientId, "client-2");
    assert.equal(initialized.controls.engagementId, "engagement-2");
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

  it("keeps an engagement-only correction refused with a missing client and saves an explicit choice", async () => {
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
        minutes: "30",
        kind: "prep",
        description: "Engagement only",
        rate: "80",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "a missing client is refused explicitly");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the parser refusal writes nothing");
    const refusedPage = new Page(refused.body);
    const refusedScope = editorScope(refusedPage, "manual");
    assert.equal(placementChoice(refusedPage, refusedScope, "client").value, "");
    assert.equal(placementChoice(refusedPage, refusedScope, "engagement").value, "engagement-1", "the visible engagement stays selected for the missing client");
    assert.equal(namedControl(refusedPage, refusedScope, "clientId").reason, "Choose a client.");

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
      const initial = {
        client: await pick("client"),
        engagement: await pick("engagement"),
        project: await pick("project"),
        rate: await form.locator('[data-rate-input]').inputValue(),
        minutes: await form.locator('[data-field="minutes"]').inputValue(),
      };
      await form.locator('[data-placement-select="client"]').selectOption("client-1");
      const chosen = await pick("client");
      const controls = await form.evaluate((node) => {
        const formElement = node as HTMLFormElement;
        const submitter = formElement.querySelector('button[value="confirm"]') as HTMLButtonElement;
        const data = new FormData(formElement, submitter);
        const fields: Record<string, string> = {};
        for (const [name, value] of data.entries()) if (typeof value === "string") fields[name] = value;
        return fields;
      });
      return { initial, chosen, controls };
    });

    assert.equal(restored.initial.client, "", "the missing client stays empty through initialization");
    assert.equal(restored.initial.engagement, "engagement-1", "the visible engagement is kept");
    assert.equal(restored.initial.project, "", "no project was supplied, so none is invented");
    assert.equal(restored.initial.rate, "80", "the explicit submitted rate survives initialization");
    assert.equal(restored.initial.minutes, "30", "the submitted minutes are restored");
    assert.equal(restored.chosen, "client-1");
    assert.equal(restored.controls.action, "confirm");

    const saved = await send(base, { method: "POST", path: "/new/time-entry", form: { ...restored.controls, action: "draft" } });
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

describe("saved entry pricing after a manual override or a stopped timer", () => {
  it("D1: refuses zero minutes on a rate override, saves 50 minutes and reopens the $80.00 entry-specific rate beside the $100.00 reference", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const details: Record<string, string> = {
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "0",
      kind: "prep",
      type: "billable",
      description: "Prepare the workshop agenda",
      rate: "80",
      action: "draft",
    };
    const refused = await send(base, { method: "POST", path: "/new/time-entry", form: details });
    assert.equal(refused.status, 400, "zero minutes is refused");
    const refusedPage = new Page(refused.body);
    const refusedScope = editorScope(refusedPage, "manual");
    assert.equal(namedControl(refusedPage, refusedScope, "minutes").reason, "minutes must be a whole number of at least 1.");
    assert.equal(namedControl(refusedPage, refusedScope, "rate").value, "80", "the submitted override text is kept");
    assert.equal(placementChoice(refusedPage, refusedScope, "engagement").value, "engagement-1", "the placement is kept");
    assert.equal(namedControl(refusedPage, refusedScope, "description").value, "Prepare the workshop agenda");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the refusal writes nothing");

    const saved = await send(base, { method: "POST", path: "/new/time-entry", form: { ...details, minutes: "50" } });
    assert.equal(saved.status, 303, "the corrected draft saves");
    assert.equal(saved.headers.location, "/time", "the draft returns to the Time ledger");

    const reopened = await send(base, { path: "/time/time-1" });
    assert.equal(reopened.status, 200, "the saved draft opens for editing");
    const page = new Page(reopened.body);
    const scope = editorScope(page, "review");
    assert.equal(namedControl(page, scope, "rate").value, "80", "the override opens literally in the shared rate field");
    const readout = visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-saved-readout")));
    assert.match(readout, /Saved on this entry: \$80\.00 per hour/u, "the saved price is named as this entry's own rate");
    assert.match(readout, /changes apply only to this entry/u, "the readout says the change stays on this entry");
    assert.equal(visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-title"))).trim(), "Engagement rate · $100.00 per hour", "the current engagement price stays a separate reference");
    assert.equal(visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-owner"))).trim(), "Spring Planning Review");
    assert.match(visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help"))), /Leave blank to use the current rate when you save/u, "clearing the field is explained as using the current rate");
    assert.equal(visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-hours"))).trim(), "0.75 h");
    assert.equal(visibleText(page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))).trim(), "$60.00");
    assert.equal(store.snapshot().engagements[0]!.hourlyRate, 100, "the engagement price is unchanged");
  });

  it("D2: reopens a stopped 09:00–09:42 draft saved at $80 with its $60.00 charge and a Reset that restores $75.00", async () => {
    const app = await startApp({ seed: seedCorrectionSite });
    app.clock.set(localInstant(9, 0, 0));
    const started = await send(app.base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "research", startedAt: "" },
    });
    assert.equal(started.status, 303, "the timer starts");
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set(localInstant(9, 42, 0));
    const stopped = await send(app.base, { method: "POST", path: "/time/timer/stop", form: { startedAt, description: "Research navigation" } });
    assert.equal(stopped.status, 303, "the timer stops into a draft");
    const draft = storedEntry(app.store, "time-1")!;
    assert.equal(draft.minutes, 42, "the draft holds the 09:00–09:42 session");
    assert.equal(draft.rate, 100, "the timer recorded the engagement price");

    const submitted = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, app.base, "/time/time-1");
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      await form.locator('[data-rate-input]').fill("80");
      await form.locator('[data-rate-input]').dispatchEvent("input");
      assert.equal((await readTimer(browser)).previewAmount, "$60.00", "the override prices the 42 minutes");
      const reset = form.locator("[data-rate-reset]");
      assert.equal(await reset.isVisible(), true, "Reset is offered while the field differs from the current price");
      assert.match(await reset.getAttribute("aria-label") ?? "", /Engagement rate · \$100\.00 per hour from Spring Planning Review/u, "Reset names its owner, source and target");
      const serialized = await serializeTimer(browser, "draft");
      assert.equal(serialized.controls.rate, "80", "the draft carries the typed rate");
      return serialized;
    });
    const saved = await send(app.base, { method: "POST", path: submitted.action, form: submitted.controls });
    assert.equal(saved.status, 303, "the draft saves");
    assert.equal(storedEntry(app.store, "time-1")!.rate, 80, "the stored draft keeps the explicit 80");

    const reopened = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, app.base, "/time/time-1");
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      const state = await readTimer(browser);
      const text = async (selector: string): Promise<string> =>
        (await form.locator(selector).first().innerText()).replace(/\s+/g, " ").trim();
      const savedReadout = await text("[data-rate-saved-readout]");
      const sourceTitle = await text("[data-rate-source-title]");
      const sourceOwner = await text("[data-rate-source-owner]");
      const help = await text("[data-rate-help]");
      const reset = form.locator("[data-rate-reset]");
      const resetLabel = await reset.getAttribute("aria-label") ?? "";
      const resetVisibleAndHidden = await reset.evaluate((node) => ({
        hidden: (node as HTMLElement).hidden,
        target: (node.parentElement?.querySelector("[data-rate-reset-reference]")?.textContent ?? "").trim(),
      }));
      await reset.click();
      const afterReset = await readTimer(browser);
      const resetValue = await form.locator('[data-rate-input]').inputValue();
      return { state, savedReadout, sourceTitle, sourceOwner, help, resetLabel, resetVisibleAndHidden, afterReset, resetValue };
    });
    assert.equal(reopened.state.minutes, "42", "the 42 minutes are kept");
    assert.equal(reopened.state.previewHours, "0.75 h", "42 minutes rounds to 0.75 h");
    assert.equal(reopened.state.previewAmount, "$60.00", "0.75 h at $80.00 is $60.00");
    assert.match(reopened.savedReadout, /Saved on this entry: \$80\.00 per hour/u, "the saved entry price is named");
    assert.equal(reopened.sourceTitle, "Engagement rate · $100.00 per hour", "Spring's current price stays a separate reference");
    assert.equal(reopened.sourceOwner, "Spring Planning Review");
    assert.match(reopened.help, /The saved rate is \$80\.00 per hour\. The current rate is Engagement rate · \$100\.00 per hour from Spring Planning Review\./u, "the help names both prices");
    assert.match(reopened.help, /Leave blank to leave this entry unpriced when you save\./u, "a blank non-manual rate leaves the entry unpriced");
    assert.match(reopened.resetLabel, /^Reset rate to Engagement rate · \$100\.00 per hour from Spring Planning Review$/u, "Reset names its owner, source and two-decimal target");
    assert.equal(reopened.resetVisibleAndHidden.hidden, false, "Reset is revealed for a differing field");
    assert.equal(reopened.resetVisibleAndHidden.target, "Resets to Engagement rate · $100.00 per hour from Spring Planning Review", "the adjacent reference names the target");
    assert.equal(reopened.resetValue, "100", "Reset assigns the current amount");
    assert.equal(reopened.afterReset.previewAmount, "$75.00", "Reset recalculates the root at the current price");
    assert.equal(storedEntry(app.store, "time-1")!.rate, 80, "Reset alone leaves the stored draft at 80");
  });

  it("keeps a saved $80.00 timer draft after its engagement price is cleared and omits Reset", async () => {
    const app = await startApp({ seed: seedCorrectionSite });
    app.clock.set(localInstant(9, 0, 0));
    await send(app.base, { method: "POST", path: "/time/timer/start", form: { projectId: "project-1", kind: "research", startedAt: "" } });
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set(localInstant(9, 42, 0));
    await send(app.base, { method: "POST", path: "/time/timer/stop", form: { startedAt, description: "Research navigation" } });
    const saved = await send(app.base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "42", description: "Research navigation", rate: "80" },
    });
    assert.equal(saved.status, 303, "the explicit rate saves");
    await app.store.updateEngagement("engagement-1", { hourlyRate: null });
    const reopened = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openLive(browser, app.base, "/time/time-1");
      const form = browser.locator('form[data-time-editor][data-mode="timer"]').first();
      const text = async (selector: string): Promise<string> =>
        (await form.locator(selector).first().innerText()).replace(/\s+/g, " ").trim();
      return {
        amount: (await readTimer(browser)).previewAmount,
        savedReadout: await text("[data-rate-saved-readout]"),
        sourceTitle: await text("[data-rate-source-title]"),
        help: await text("[data-rate-help]"),
        resetCount: await form.locator("[data-rate-reset]").count(),
        resetVisible: await form.locator("[data-rate-reset]").count() === 0 ? false : await form.locator("[data-rate-reset]").first().isVisible(),
      };
    });
    assert.equal(reopened.amount, "$60.00", "the saved $80.00 still prices 0.75 h");
    assert.match(reopened.savedReadout, /Saved on this entry: \$80\.00 per hour/u);
    assert.equal(reopened.sourceTitle, "No rate set", "the cleared engagement names no current price");
    assert.match(reopened.help, /The current rate is unavailable, so a blank rate leaves this entry unpriced\./u, "the help says the inherited rate is unavailable rather than implying it can be inherited");
    assert.equal(reopened.resetCount, 0, "no Reset is rendered without a current price");
    assert.equal(reopened.resetVisible, false);
  });

  it("keeps a malformed saved manual rate literal, reports it and withholds the amount until it is corrected", async () => {
    const { store, base } = await startApp({ seed: seedCorrectionSite });
    const created = await store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 50,
      kind: "prep",
      type: "billable",
      description: "Prepare the workshop agenda",
      state: "draft",
      source: "manual",
      rate: 101,
    });
    assert.equal(created.id, "time-1");
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const form = { id: "time-1", minutes: "50", description: "Prepare the workshop agenda", rate: " 80 " };
    const served = await send(base, { path: "/time/time-1" });
    const initial = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, served.body, 200);
      const root = browser.locator('form[data-time-editor][data-mode="review"]').first();
      return {
        value: await root.locator('[data-field="rate"]').inputValue(),
        saved: await root.locator("[data-rate-saved-readout]").innerText(),
      };
    });
    assert.equal(initial.value, "101", "the saved explicit rate opens literally");
    assert.match(initial.saved, /Saved on this entry: \$101\.00 per hour/u);
    assert.equal(store.snapshot().engagements[0]!.hourlyRate, 100, "the engagement price stays 100");

    const malformed = await send(base, { method: "POST", path: "/time/time-1", form: { ...form, rate: " 80 " } });
    assert.equal(malformed.status, 400, "a padded rate text is not a dollar amount");
    const malformedPage = new Page(malformed.body);
    const malformedScope = editorScope(malformedPage, "review");
    assert.equal(namedControl(malformedPage, malformedScope, "rate").value, " 80 ", "the submitted spelling is retained literally");
    assert.equal(namedControl(malformedPage, malformedScope, "rate").invalid, true, "Rate is marked invalid");
    assert.match(
      namedControl(malformedPage, malformedScope, "rate").reason,
      /rate must be a nonnegative dollar amount with at most two decimal places\./u,
      "the associated error names the malformed amount",
    );
    assert.equal(
      visibleText(malformedPage.descendants(malformedScope).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))),
      "\u2014",
      "the amount is withheld for malformed text",
    );
    const live = await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await openRendered(browser, base, malformed.body, 400);
      const root = browser.locator('form[data-time-editor][data-mode="review"]').first();
      return {
        value: await root.locator('[data-field="rate"]').inputValue(),
        amount: await root.locator("[data-preview-amount]").innerText(),
        error: await root.locator('[data-field-error="rate"]').innerText(),
      };
    });
    assert.equal(live.value, " 80 ", "the literal text survives browser initialization");
    assert.equal(live.amount, "\u2014", "the browser withholds the malformed amount");
    assert.match(live.error, /nonnegative dollar amount/u, "the associated error survives initialization");
    assert.equal(storedEntry(store, "time-1")!.rate, 101, "the refusal writes nothing");

    const corrected = await send(base, { method: "POST", path: "/time/time-1", form: { ...form, rate: "60.00" } });
    assert.equal(corrected.status, 303, "the corrected price saves");
    assert.equal(storedEntry(store, "time-1")!.rate, 60);
    const reopened = new Page((await send(base, { path: "/time/time-1" })).body);
    assert.equal(
      visibleText(reopened.descendants(editorScope(reopened, "review")).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))),
      "$45.00",
      "0.75 h at $60.00 is $45.00",
    );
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

/** The one alert the refusal shows, as a person reads it: every word the alert states, in order. */
function alertText(page: Page): string {
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return visibleText(alerts[0]);
}

/**
 * The problems the alert lists, in the order a person reads them. The alert's
 * own summary sentence is not a listed problem, so an assertion on this list
 * alone would miss a raw sentence stated above it; every alert assertion here
 * therefore also compares the complete {@link alertText}.
 */
function alertItems(page: Page): readonly string[] {
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return page
    .descendants(alerts[0])
    .filter((element) => element.tag === "li")
    .map((item) => visibleText(item));
}

/** The reason and remedy an archived submitted project reports, verbatim. */
const UNAVAILABLE_PROJECT_REASON =
  "Website Refresh is unavailable. Choose another project or select Unassigned.";

/** The reason and remedy a visible engagement owned by another client reports. */
const FOREIGN_ENGAGEMENT_REASON = "Support belongs to South, not North. Choose an engagement for North.";

/** How many separate times one phrase is read in a piece of page text. */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("scriptless selection-aware billing guidance", () => {
  it("D1: a scriptless Birch refusal keeps pending guidance, follows Survey and saves the inherited draft", async () => {
    const { store, base } = await startApp({ seed: seedBirchSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    assert.equal(ledger().length, 0, "the ledger starts empty");
    const details: Record<string, string> = {
      clientId: "client-1",
      engagementId: "",
      projectId: "",
      date: "2026-12-18",
      minutes: "20",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "",
      action: "draft",
    };
    const refused = await send(base, { method: "POST", path: "/new/time-entry", form: details });
    assert.equal(refused.status, 400, "an empty engagement is refused");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(
      namedControl(page, scope, "engagementId").reason,
      "Choose an engagement for this client.",
      "the engagement message is associated with Engagement",
    );
    assert.equal(namedControl(page, scope, "description").value, "Planning", "the entered details are retained");
    assert.equal(namedControl(page, scope, "minutes").value, "20", "the entered minutes are retained");
    assert.equal(namedControl(page, scope, "rate").value, "", "the rate stays empty");
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const pendingRead = await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      const pending = await readScriptlessCard(browser);
      const serialized = await serializeEditor(browser, "draft");
      return { pending, serialized };
    });
    assert.equal(pendingRead.pending.currentRule, "Choose an engagement to see its rounding rule.", "the pending rule is shown");
    assert.equal(pendingRead.pending.source, "Choose an engagement to see its rate.", "the pending source is shown");
    assert.equal(pendingRead.pending.link, null, "no engagement link shows while unresolved");
    assert.equal(pendingRead.pending.neutralVisible, false, "the pending row stands in without the neutral row");
    assert.equal(pendingRead.pending.liveVisible, true, "the pending placement shows its own row");
    assert.equal(pendingRead.pending.multiplier, "—", "the pending row claims no multiplier");
    assert.equal(pendingRead.pending.amount, "—", "the pending row claims no amount");
    assert.equal(pendingRead.pending.submittedMinutes, "20 min", "the submitted minutes stay labelled");
    assert.equal(pendingRead.pending.submittedHours, "—", "the submitted rounded hours are withheld");
    assert.equal(pendingRead.pending.submittedRule, "Choose an engagement to see its rounding rule.", "the submitted rule is pending");
    assert.equal(pendingRead.pending.submittedAmount, "—", "the submitted total is withheld");

    const retried = await send(base, { method: "POST", path: "/new/time-entry", form: pendingRead.serialized.controls });
    assert.equal(retried.status, 400, "the unchanged retry is refused again");
    assert.equal(ledger().length, 0, "the unchanged retry keeps the ledger empty");
    const retryRead = await withScriptlessPage(async (browser) => {
      await openScriptless(retried.body, browser);
      return await readScriptlessCard(browser);
    });
    assert.equal(retryRead.currentRule, "Choose an engagement to see its rounding rule.", "the retry keeps the pending rule");
    assert.equal(retryRead.source, "Choose an engagement to see its rate.", "the retry keeps the pending source");

    const chosen = await withScriptlessPage(async (browser) => {
      await openScriptless(retried.body, browser);
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-1");
      const card = await readScriptlessCard(browser);
      const serialized = await serializeEditor(browser, "draft");
      return { card, serialized };
    });
    assert.equal(chosen.card.currentRule, "Exact minutes", "Survey shows its own rounding rule");
    assert.equal(chosen.card.source, "Client rate · $120.00 per hour Birch Studio", "the source names the inherited client rate");
    assert.equal(chosen.card.link, "Survey", "Survey's own link is visible");
    assert.match(chosen.card.help, /Leave blank to use this rate: Client rate · \$120\.00 per hour from Birch Studio\./u, "the help names the inherited rate");
    assert.equal(chosen.card.neutralVisible, true, "the charge stays neutral before resubmission");
    assert.equal(chosen.card.submittedRule, "Choose an engagement to see its rounding rule.", "the pending history is unchanged");

    const saved = await send(base, { method: "POST", path: chosen.serialized.action, form: chosen.serialized.controls });
    assert.equal(saved.status, 303, "the chosen engagement saves");
    assert.equal(saved.headers.location, "/time", "the draft redirects to the ledger");
    const entries = ledger();
    assert.equal(entries.length, 1, "exactly one draft is stored");
    const entry = entries[0]!;
    assert.equal(entry.engagementId, "engagement-1");
    assert.equal(entry.state, "draft");
    assert.equal(entry.minutes, 20);
    assert.equal((entry as unknown as Record<string, unknown>)["rateInherited"], true, "the draft inherits the client rate");
    assert.equal(entry.rate, 120);
    assert.equal(entry.amount, 40);
  });

  it("keeps the scriptless rule, rate and link in step through a client, foreign and replacement selection", async () => {
    const { base } = await startApp({ seed: seedSecondClientSite });
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200, "the Log time page is served");
    const cleared = await withScriptlessPage(async (browser) => {
      await openScriptless(fresh.body, browser);
      await browser.locator('[data-placement-select="client"]').first().selectOption("client-1");
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-1");
      await browser.locator('[data-placement-select="client"]').first().selectOption("");
      return await readScriptlessCard(browser);
    });
    assert.equal(cleared.currentRule, "Choose an engagement to see its rounding rule.", "clearing the client restores the pending rule");
    assert.equal(cleared.link, null, "no engagement link shows without a client");
    assert.equal(cleared.help.includes("Choose an engagement to see its applicable rate."), true, "the rate prompt remains");

    const foreign = await withScriptlessPage(async (browser) => {
      await openScriptless(fresh.body, browser);
      await browser.locator('[data-placement-select="client"]').first().selectOption("client-1");
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-3");
      return await readScriptlessCard(browser);
    });
    assert.equal(foreign.currentRule, "Choose an engagement to see its rounding rule.", "a foreign engagement keeps the pending rule");
    assert.equal(foreign.link, null, "a foreign engagement exposes no link");

    const replaced = await withScriptlessPage(async (browser) => {
      await openScriptless(fresh.body, browser);
      await browser.locator('[data-placement-select="client"]').first().selectOption("client-2");
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-3");
      return await readScriptlessCard(browser);
    });
    assert.equal(replaced.currentRule, "Nearest half hour", "the replacement shows its own rule");
    assert.equal(replaced.source, "Engagement rate · $200.00 per hour Support", "the replacement names its own rate");
    assert.equal(replaced.link, "Support", "the replacement exposes its own link");
    assert.match(replaced.help, /Leave blank to use this rate: Engagement rate · \$200\.00 per hour from Support\./u, "the replacement's help names its rate");
  });

  it("D2: a scriptless date refusal follows Annual and saves the confirmed half-hour entry", async () => {
    const { store, base } = await startApp({ seed: seedRetainerSite });
    const ledger = () => store.snapshot().timeEntries ?? [];
    const refused = await send(base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "",
        date: "",
        minutes: "20",
        kind: "prep",
        type: "billable",
        description: "Planning",
        rate: "",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400, "an empty Date is refused");
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    assert.equal(namedControl(page, scope, "date").reason, "Choose a date.", "the Date error is associated with Date");
    assert.equal(namedControl(page, scope, "description").value, "Planning", "the entered details are retained");
    assert.equal(ledger().length, 0, "the refusal writes nothing");

    const spring = await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      return await readScriptlessCard(browser);
    });
    assert.equal(spring.currentRule, "Nearest quarter hour", "Spring's rule is shown");
    assert.equal(spring.submittedRule, "Nearest quarter hour", "the submitted rule is labelled");
    assert.equal(spring.submittedHours, "0.25 h", "the submitted rounded hours are labelled");
    assert.equal(spring.submittedAmount, "$25.00", "the submitted total is labelled");
    assert.equal(spring.currentHours, "0.25 h", "the current rounded value shows the submitted figure");
    assert.equal(spring.link, "Spring Planning Review", "Spring's link is visible");
    assert.equal(spring.neutralVisible, false, "the charge stays calculated while the pair is kept");

    const cleared = await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("");
      return await readScriptlessCard(browser);
    });
    assert.equal(cleared.currentRule, "Choose an engagement to see its rounding rule.", "clearing restores the pending rule");
    assert.equal(cleared.currentHours, "—", "clearing withdraws the current rounded value");
    assert.equal(cleared.neutralVisible, true, "clearing shows the neutral charge");
    assert.equal(cleared.neutralText, "Check entry details —", "the neutral charge reads its own wording");
    assert.equal(cleared.link, null, "clearing hides the engagement link");
    assert.equal(cleared.submittedRule, "Nearest quarter hour", "the submitted rule still describes Spring");
    assert.equal(cleared.submittedHours, "0.25 h", "the submitted hours still describe Spring");

    const annual = await withScriptlessPage(async (browser) => {
      await openScriptless(refused.body, browser);
      await browser.locator('[data-placement-select="engagement"]').first().selectOption("engagement-2");
      const card = await readScriptlessCard(browser);
      const serialized = await serializeEditor(browser, "confirm");
      return { card, serialized };
    });
    assert.equal(annual.card.currentRule, "Nearest half hour", "Annual's rule is shown immediately");
    assert.equal(annual.card.link, "Annual Advisory Retainer", "Annual's link is visible");
    assert.equal(annual.card.source, "Engagement rate · $200.00 per hour Annual Advisory Retainer", "Annual's rate source is shown");
    assert.equal(annual.card.neutralVisible, true, "the current charge stays neutral before resubmission");
    assert.equal(annual.card.currentHours, "—", "the previous hours are not presented as the new selection's result");

    const saved = await send(base, {
      method: "POST",
      path: annual.serialized.action,
      form: { ...annual.serialized.controls, date: "2026-12-18" },
    });
    assert.equal(saved.status, 303, "the confirmed entry saves");
    assert.equal(saved.headers.location, "/time", "the entry redirects to the ledger");
    const entries = ledger();
    assert.equal(entries.length, 1, "one entry is stored");
    const entry = entries[0]!;
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.state, "confirmed");
    assert.equal(entry.description, "Planning");
    assert.equal(entry.minutes, 20);
    assert.equal(entry.roundingRule, "half_hour");
    assert.equal((entry as unknown as Record<string, unknown>)["rateInherited"], true, "the entry inherits Annual's rate");
    assert.equal(entry.rate, 200);
    assert.equal(entry.amount, 100);
  });
});
