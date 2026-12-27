/**
 * Registered-server tests for the Time ledger composition: the controlled-clock
 * D3 sequence, the corrected Time forms, the memo heading and the stopped-draft
 * fragment destination.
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
import { FormPage, readForm } from "./form-page.ts";
import { Page, attrOf, exactText, visibleText, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-pages-"));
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
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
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
  readonly at: (hour: number, minute: number) => void;
}

/** The controlled clock over Friday 18 December 2026 in UTC. */
function controlledClock(): Clock {
  let instant = Date.UTC(2026, 11, 18, 9, 0);
  return {
    now: () => new Date(instant),
    at: (hour: number, minute: number) => {
      instant = Date.UTC(2026, 11, 18, hour, minute);
    },
  };
}

/** One store and one registered server sharing the controlled clock. */
async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const routes: Routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

/** North / Build / Launch priced at $100, South / Support priced at $100, prefix DEMO. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO", weekly_target_hours: 25 });
}

describe("registered Time pages", () => {
  it("runs the controlled-clock D3 sequence from start to invoice preview", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    // Start at 09:00 on project-1 from the Time page's own guarded target.
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Project preparation", startedAt: "" },
    });
    assert.equal(started.status, 303);
    assert.equal(started.headers.location, "/time");
    const running = store.snapshot().runningTimer;
    assert.ok(running !== null && running !== undefined, "the timer started");
    const startedAt = running.startedAt;

    // The running timer is visible on the ledger, /tasks and the client page.
    for (const path of ["/time", "/tasks", "/clients/client-1"]) {
      const page = await send(base, { path });
      assert.equal(page.status, 200, `${path} answers 200`);
      assert.match(page.body, /data-timer="1"/, `${path} shows the live timer bar`);
    }

    // Pause at 09:10, resume at 09:20, stop at 09:42.
    clock.at(9, 10);
    const paused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(paused.status, 303);
    assert.equal(paused.headers.location, "/time");
    clock.at(9, 20);
    const resumed = await send(base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
    assert.equal(resumed.status, 303);
    clock.at(9, 42);
    const stopped = await send(base, { method: "POST", path: "/time/timer/stop", form: { startedAt, description: "Project preparation" } });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.location, "/time/time-1", "the stop redirects to the committed entry's own page");

    const draft = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1");
    assert.ok(draft !== undefined, "the stopped session saved one draft");
    assert.equal(draft.minutes, 32, "32 active minutes across the pause");
    assert.equal(draft.state, "draft");

    // The draft is visible on the ledger with its fragment target.
    const ledger = await send(base, { path: "/time" });
    assert.equal(ledger.status, 200);
    assert.match(ledger.body, /data-draft-entry="time-1"/);
    assert.match(ledger.body, /href="#time-1"/);

    // Confirm it as Project preparation from the fragment editor's own target.
    const confirmed = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", state: "confirmed", description: "Project preparation" },
    });
    assert.equal(confirmed.status, 303);
    assert.equal(confirmed.headers.location, "/time");

    const entry = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === "time-1");
    assert.equal(entry?.state, "confirmed");

    // The confirmed entry appears in that client's unbilled group.
    const unbilled = await send(base, { path: "/time" });
    assert.match(unbilled.body, /data-unbilled-entry="time-1"/);
    assert.match(unbilled.body, /data-unbilled-client="client-1"/);

    // The populated invoice preview includes it and its rate totals $100.
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    const previewPage = new Page(preview.body);
    assert.equal(previewPage.withAttr("data-invoice-review").length, 1, "the preview is the reviewed page");
    assert.match(exactText(previewPage.withAttr("data-invoice-memo-text")[0]), /Project preparation/);
    assert.match(exactText(previewPage.withAttr("data-invoice-memo-text")[0]), /DEMO-12/);
    assert.equal(visibleText(previewPage.withAttr("data-invoice-amount")[0]), "$50");
    assert.equal(
      visibleText(previewPage.withAttr("data-invoice-summary")[0]),
      "0.5 hours · 1 entry · 1 client",
    );
    assert.equal(visibleText(previewPage.withAttr("data-invoice-prefix")[0]), "DEMO-");
  });

  it("renders the memo heading with a Back to Time link and the full-width period form", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const memo = await send(base, { path: "/time/invoice-memo" });
    assert.equal(memo.status, 200);
    const memoPage = new Page(memo.body);
    const heading = memoPage.withAttr("data-memo-heading")[0];
    assert.match(visibleText(heading), /Invoice memo/, "the page heading names the memo screen");
    assert.equal(
      memoPage.withAttr("data-back-to-time").length,
      1,
      "the heading carries a Back to Time link",
    );
    const backLink = memoPage.withAttr("data-back-to-time")[0];
    assert.equal(backLink.href, "/time", "Back to Time returns to the ledger");
    assert.equal(visibleText(backLink), "Back to Time");
    const period = new FormPage(memoPage, memoPage.withAttr("data-invoice-period")[0]);
    assert.equal(period.action, "/time/invoice-memo/preview");
    assert.equal(period.method, "post");
    assert.equal(period.submitLabel, "Update preview");
    assert.equal(period.control("suffix")?.required, true);
    assert.equal(period.control("suffix")?.label, "Invoice suffix");
    assert.equal(period.value("suffix"), "");
    assert.equal(period.control("from")?.label, "From");
    assert.equal(period.control("from")?.required, true);
    assert.equal(period.value("from"), "2026-12-14");
    assert.equal(period.control("to")?.label, "To");
    assert.equal(period.value("to"), "2026-12-18");
    assert.equal(visibleText(memoPage.withAttr("data-invoice-prefix")[0]), "DEMO-");
  });

  it("corrects a Time settings refusal in place with the submitted values", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const refused = await send(base, {
      method: "POST",
      path: "/time/settings",
      form: { weekly_target_hours: "own", idle_prompt_minutes: "45", invoice_prefix: "DEMO" },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /data-time-editor/);
    assert.match(refused.body, /data-mode="settings"/);
    assert.match(refused.body, /name="weekly_target_hours"[^>]*value="own"/);
    assert.match(refused.body, /name="idle_prompt_minutes"[^>]*value="45"/);
    assert.match(refused.body, /action="\/time\/settings"/);
  });

  it("D3: associates a store refusal on the invoice prefix and retains the fetched values", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const before = JSON.stringify(store.snapshot().settings);
    const submitted = {
      weekly_target_hours: "30",
      idle_prompt_minutes: "45",
      invoice_prefix: "AC\nME",
    };
    const refused = await send(base, { method: "POST", path: "/time/settings", form: submitted });
    assert.equal(refused.status, 400, "an invoice prefix must be single-line text");

    const page = new Page(refused.body);
    const matches = page
      .withAttr("data-time-editor")
      .filter((element) => element.tag === "form" && attrOf(element, "data-mode") === "settings");
    assert.equal(matches.length, 1, "the refusal serves one settings editor");
    const scope = matches[0]!;
    assert.equal(attrOf(scope, "action"), "/time/settings");

    const control = (field: string): PageElement => {
      const found = page.descendants(scope).find((element) => attrOf(element, "data-field") === field);
      assert.ok(found !== undefined, `the settings editor shows a ${field} control`);
      return found!;
    };
    const prefix = control("invoice_prefix");
    assert.equal(attrOf(prefix, "aria-invalid"), "true", "the Invoice prefix control is marked invalid");
    const tokens = attrOf(prefix, "aria-describedby").split(/\s+/).filter((token) => token !== "");
    assert.ok(tokens.length > 0, "the Invoice prefix control carries an accessible description");
    const targets = tokens.map((token) => page.byId(token));
    assert.ok(targets.every((target) => target !== undefined), "every description token resolves to a rendered element");
    for (const target of targets) {
      assert.equal(attrOf(target, "data-field-error"), "invoice_prefix");
    }
    assert.match(
      targets.map((target) => visibleText(target)).join(" "),
      /invoice_prefix must be single-line text/,
      "the accessible description resolves to the visible single-line reason",
    );
    assert.equal(attrOf(prefix, "value"), submitted.invoice_prefix, "the submitted string is retained");
    assert.equal(attrOf(control("weekly_target_hours"), "value"), "30", "the weekly target retains 30");
    assert.equal(attrOf(control("idle_prompt_minutes"), "value"), "45", "the idle prompt retains 45");
    assert.match(
      visibleText(page.first(scope, "data-invoice-example-suffix")),
      /-12/,
      "the example suffix survives the correction",
    );
    const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
    assert.equal(alerts.length, 1, "the refusal shows one summary alert");
    assert.match(visibleText(alerts[0]), /single-line text/);
    assert.equal(JSON.stringify(store.snapshot().settings), before, "the refused save changes nothing");
    assert.equal(store.snapshot().settings!.invoice_prefix, "DEMO", "the stored prefix remains DEMO");
  });

  it("restores the invoice period form and compact rate editors on a refused preview", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-14",
      minutes: 60,
      kind: "build",
      rate: null,
      description: "Unpriced work",
      state: "confirmed",
    });
    const refused = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(refused.status, 400);
    const page = new Page(refused.body);
    const period = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(period.action, "/time/invoice-memo/preview", "the period form keeps its preview target");
    assert.equal(period.value("suffix"), "", "the submitted blank suffix is restored blank");
    assert.equal(period.control("suffix")?.required, true);
    assert.equal(period.value("from"), "2026-12-14");
    assert.equal(period.value("to"), "2026-12-18");
    const alert = page.having("role", "alert");
    assert.equal(alert.length, 1, "the refusal shows one summary alert");
    assert.match(visibleText(alert[0]), /nonblank/i, "the refusal names the empty suffix");

    // The unpriced entry links to its own compact editor, whose rate is editable
    // and whose form posts to that entry's own target.
    const unpriced = page.withAttr("data-unpriced-editor");
    assert.equal(unpriced.length, 1, "the refusal names the unpriced entry's compact editor");
    assert.equal(visibleText(unpriced[0]), "Unpriced work time-1");
    const editors = page.withAttr("data-unpriced-editors");
    assert.equal(editors.length, 1, "the refusal carries the compact rate editors");
    const entryEditors = page
      .descendants(editors[0])
      .filter((element) => element.tag === "form")
      .map((element) => new FormPage(new Page(element.outer), new Page(element.outer).elements[0]));
    const entryEditor = entryEditors.filter((form) => form.action === "/time/time-1");
    assert.equal(entryEditor.length, 1, "the unpriced entry's editor posts to its own target");
    const rate = entryEditor[0].control("rate");
    assert.ok(rate !== undefined, "the compact editor offers its rate control");
    assert.equal(rate!.required, false, "the rate stays editable");
    assert.equal(rate!.value, "");
  });

  it("returns a corrected Start timer form with populated placement controls", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const refused = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-9", kind: "build", note: "Planning", startedAt: "" },
    });
    assert.equal(refused.status, 400);
    const { form } = correctionOf(refused.body, "timer-start");
    assert.equal(form.alert, "Choose an available project.", "the correction page states the unknown project refusal");
    assert.equal(form.method, "post", "the correction posts back to the guarded target");
    assert.equal(form.action, "/time/timer/start", "the correction posts to the timer-start target");
    assert.equal(form.submitLabel, "Start timer", "the correction offers the Start timer submit");
    assert.deepEqual(
      form.visible("clientId")?.choices.map((choice) => ({ value: choice.value, label: choice.label })),
      [
        { value: "", label: "Choose a client" },
        { value: "client-1", label: "North" },
        { value: "client-2", label: "South" },
      ],
      "the correction offers the seeded clients in stored order",
    );
    assert.deepEqual(
      form.visible("engagementId")?.choices.map((choice) => ({ value: choice.value, label: choice.label })),
      [
        { value: "", label: "Choose a client first" },
        { value: "engagement-1", label: "Build" },
        { value: "engagement-2", label: "Support" },
      ],
      "the correction offers the seeded engagements with their stored IDs",
    );
    assert.deepEqual(
      form.visible("projectId")?.choices.map((choice) => ({ value: choice.value, label: choice.label })),
      [
        { value: "", label: "Engagement only" },
        { value: "project-1", label: "Launch" },
      ],
      "the correction offers the seeded project with its stored ID",
    );
    assert.equal(form.value("kind"), "build", "the correction keeps the submitted Build kind");
    const note = form.visible("note");
    assert.ok(note !== undefined, "the correction serves the visible note control");
    assert.equal(note!.label, "Note (optional)", "the note caption names the field optional");
    assert.equal(note!.optional, true, "the associated label marks the note optional");
    assert.equal(note!.required, false, "the note stays non-required");
    assert.equal(note!.value, "Planning", "the submitted note reads back");
    assert.equal(
      attrOf(note!.element, "placeholder"),
      "What are you working on?",
      "the note keeps its placeholder",
    );
  });

  it("D1: retries a refused pause on the same session and leaves the header on the submitted identity", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    clock.at(9, 0);
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Project preparation", startedAt: "" },
    });
    assert.equal(started.status, 303);
    const startedAt = store.snapshot().runningTimer!.startedAt;
    assert.equal(startedAt, "2026-12-18T09:00:00.000Z");

    clock.at(9, 10);
    const paused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(paused.status, 303);
    assert.equal(store.snapshot().runningTimer!.pausedAt, "2026-12-18T09:10:00.000Z");

    // Pausing an already-paused session is refused with the retry form.
    clock.at(9, 15);
    const refused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(refused.status, 400);
    const correction = correctionOf(refused.body, "timer-pause");
    assert.equal(correction.form.alert, "The running timer is already paused");
    assert.equal(correction.form.method, "post");
    assert.equal(correction.form.action, "/time/timer/pause");
    assert.equal(correction.form.submitLabel, "Retry pause");
    assert.deepEqual(refreshLinkOf(correction.form), { label: "Refresh Time", href: "/time" });
    assert.deepEqual(
      correction.form.controls.map((control) => ({ name: control.name, hidden: control.hidden, value: control.value })),
      [{ name: "startedAt", hidden: true, value: "2026-12-18T09:00:00.000Z" }],
      "the retry carries exactly the one hidden session identity",
    );
    assert.equal(headerSession(refused.body), "2026-12-18T09:00:00.000Z");
    // The correction is its own form, not the header controls or Start timer dialog.
    assert.equal(correction.insideDialog, false);
    assert.equal(correction.insideHeader, false);

    // The same session resumes at 09:20, so the saved retry pauses it at 09:25.
    clock.at(9, 20);
    const resumed = await send(base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
    assert.equal(resumed.status, 303);
    clock.at(9, 25);
    const retried = await send(base, {
      method: "POST",
      path: correction.form.action,
      form: { ...correction.form.values },
    });
    assert.equal(retried.status, 303);
    assert.equal(retried.headers.location, "/time");
    assert.equal(store.snapshot().runningTimer!.pausedAt, "2026-12-18T09:25:00.000Z");
  });

  it("D2: retries a refused resume on the same session and records only the closed pause", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    clock.at(9, 0);
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Project preparation", startedAt: "" },
    });
    assert.equal(started.status, 303);
    const startedAt = store.snapshot().runningTimer!.startedAt;
    assert.equal(startedAt, "2026-12-18T09:00:00.000Z");

    // Resuming an active session is refused with the retry form.
    clock.at(9, 5);
    const refused = await send(base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
    assert.equal(refused.status, 400);
    const correction = correctionOf(refused.body, "timer-resume");
    assert.equal(correction.form.alert, "The running timer is not paused");
    assert.equal(correction.form.method, "post");
    assert.equal(correction.form.action, "/time/timer/resume");
    assert.equal(correction.form.submitLabel, "Retry resume");
    assert.deepEqual(refreshLinkOf(correction.form), { label: "Refresh Time", href: "/time" });
    assert.deepEqual(
      correction.form.controls.map((control) => ({ name: control.name, hidden: control.hidden, value: control.value })),
      [{ name: "startedAt", hidden: true, value: "2026-12-18T09:00:00.000Z" }],
      "the retry carries exactly the one hidden session identity",
    );
    assert.equal(correction.insideDialog, false);
    assert.equal(correction.insideHeader, false);

    // The same session pauses at 09:10, so the saved retry resumes it at 09:15.
    clock.at(9, 10);
    const paused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(paused.status, 303);
    clock.at(9, 15);
    const retried = await send(base, {
      method: "POST",
      path: correction.form.action,
      form: { ...correction.form.values },
    });
    assert.equal(retried.status, 303);
    assert.equal(retried.headers.location, "/time");
    const resumed = store.snapshot().runningTimer!;
    assert.equal(resumed.pausedAt, undefined);
    assert.equal(resumed.pausedMs, 300000);
  });

  it("D4: refuses a Pause that overlaps the closed pause and keeps the running session at 30 minutes", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    clock.at(9, 0);
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Project preparation", startedAt: "" },
    });
    assert.equal(started.status, 303);
    const startedAt = store.snapshot().runningTimer!.startedAt;
    assert.equal(startedAt, "2026-12-18T09:00:00.000Z");

    clock.at(9, 10);
    const paused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(paused.status, 303);
    clock.at(9, 25);
    const resumed = await send(base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
    assert.equal(resumed.status, 303);

    // The store clock moves back inside the closed pause, so the appended open
    // pause overlaps it and the complete history is refused.
    clock.at(9, 15);
    const refused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(refused.status, 400);
    const correction = correctionOf(refused.body, "timer-pause");
    assert.equal(correction.form.alert, "pauses must be chronological, nonoverlapping intervals");
    assert.equal(correction.form.action, "/time/timer/pause");
    assert.deepEqual(
      correction.form.controls.map((control) => ({ name: control.name, hidden: control.hidden, value: control.value })),
      [{ name: "startedAt", hidden: true, value: "2026-12-18T09:00:00.000Z" }],
      "the retry keeps the submitted session identity",
    );
    assert.equal(headerSession(refused.body), "2026-12-18T09:00:00.000Z");

    // At 09:45 the refused pause changed nothing: one closed pause, 30 active minutes.
    clock.at(9, 45);
    const running = store.snapshot().runningTimer!;
    assert.equal(running.startedAt, startedAt);
    assert.equal(running.pausedAt, undefined);
    assert.deepEqual(running.pauses, [["2026-12-18T09:10:00.000Z", "2026-12-18T09:25:00.000Z"]]);
    const view = store.getRunningTimer(clock.now());
    assert.ok(view !== null, "the session is still running at 09:45");
    assert.equal(view!.paused, false);
    assert.equal(view!.elapsedMs, 1_800_000);
    assert.equal(view!.elapsedMinutes, 30);

    const ledger = await send(base, { path: "/time" });
    assert.equal(ledger.status, 200);
    const page = new Page(ledger.body);
    const bar = page.withAttr("data-timer")[0];
    assert.ok(bar !== undefined, "the ledger shows the running timer bar");
    assert.equal(attrOf(bar, "data-started-at"), startedAt, "the bar shows the same session");
    const clockElement = page.within(bar, "data-timer-clock")[0];
    assert.ok(clockElement !== undefined, "the bar shows its elapsed clock");
    assert.equal(
      (visibleText(clockElement).match(/\d{2}:\d{2}:\d{2}/u) ?? [""])[0],
      "00:30:00",
      "30 active minutes are shown at 09:45",
    );
    const actions = page.within(bar, "data-timer-action").map((element) => attrOf(element, "data-timer-action"));
    assert.ok(actions.includes("pause"), "Pause stays available on the running session");
    assert.equal(actions.includes("resume"), false, "the session offers no resume");
  });

  it("D3: a stale pause keeps the submitted identity while the header shows the replacement session", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    clock.at(9, 0);
    const first = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "First", startedAt: "" },
    });
    assert.equal(first.status, 303);
    const previous = store.snapshot().runningTimer!.startedAt;
    assert.equal(previous, "2026-12-18T09:00:00.000Z");

    clock.at(9, 30);
    const replaced = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Replacement", startedAt: previous },
    });
    assert.equal(replaced.status, 303);
    const replacement = store.snapshot().runningTimer!;
    assert.equal(replacement.startedAt, "2026-12-18T09:30:00.000Z");
    const pausesBefore = JSON.stringify(replacement.pauses);

    clock.at(9, 35);
    const refused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt: previous } });
    assert.equal(refused.status, 400);
    const correction = correctionOf(refused.body, "timer-pause");
    assert.equal(correction.form.alert, "The timer changed. Refresh the page and try again.");
    assert.equal(correction.form.action, "/time/timer/pause");
    assert.equal(correction.form.submitLabel, "Retry pause");
    assert.deepEqual(refreshLinkOf(correction.form), { label: "Refresh Time", href: "/time" });
    assert.deepEqual(
      correction.form.controls.map((control) => ({ name: control.name, hidden: control.hidden, value: control.value })),
      [{ name: "startedAt", hidden: true, value: "2026-12-18T09:00:00.000Z" }],
      "the retry keeps the submitted session identity",
    );
    assert.equal(headerSession(refused.body), "2026-12-18T09:30:00.000Z", "the header shows the replacement session");

    // Replaying the saved retry stays refused and changes nothing.
    clock.at(9, 40);
    const replayed = await send(base, {
      method: "POST",
      path: correction.form.action,
      form: { ...correction.form.values },
    });
    assert.equal(replayed.status, 400);
    assert.equal(correctionOf(replayed.body, "timer-pause").form.alert, "The timer changed. Refresh the page and try again.");
    const still = store.snapshot().runningTimer!;
    assert.equal(still.startedAt, "2026-12-18T09:30:00.000Z");
    assert.equal(JSON.stringify(still.pauses), pausesBefore);
  });

  it("keeps the refresh guidance and no retry form for a missing or malformed session identity", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await store.startTimer({ projectId: "project-1", kind: "build", note: "Project preparation" });

    const submissions: readonly Record<string, string>[] = [{}, { startedAt: "not-a-timestamp" }];
    for (const form of submissions) {
      const refused = await send(base, { method: "POST", path: "/time/timer/pause", form });
      assert.equal(refused.status, 400);
      const page = new Page(refused.body);
      assert.equal(
        page.withAttr("data-time-error-form").length,
        0,
        "an unreadable identity manufactures no retry form",
      );
      const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
      assert.equal(alerts.length, 1, "the refusal summary is still shown");
      assert.equal(
        visibleText(alerts[0]),
        "The timer session could not be read. Refresh the page.",
      );
      assert.equal(store.snapshot().runningTimer!.pausedAt, undefined, "the session stays active");
    }
  });
  it("D2: refuses a stop end before the start and after now, then saves the corrected 30-minute draft", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "research", note: "" },
    });
    assert.equal(started.status, 303, "the timer starts at 09:00");
    const session = store.snapshot().runningTimer!;
    assert.equal(session.startedAt, "2026-12-18T09:00:00.000Z");
    clock.at(10, 0);

    const before = JSON.stringify(store.snapshot());
    const tooEarly = await send(base, {
      method: "POST",
      path: "/time/timer/stop",
      form: {
        startedAt: session.startedAt,
        description: "Planning",
        endDate: "2026-12-18",
        endTime: "08:59",
      },
    });
    assert.equal(tooEarly.status, 400, "an end before the timer start is refused");
    const early = stopCorrectionOf(tooEarly.body);
    assert.equal(early.action, "/time/timer/stop", "the correction posts to the guarded stop route");
    assert.equal(
      early.form.alert,
      "Choose an end time at or after the timer start.",
      "the alert states the lower-bound instruction once",
    );
    assert.deepEqual(early.form.alertItems, ["Choose an end time at or after the timer start."], "the alert lists the instruction once");
    const earlyEnd = early.form.visible("endTime");
    assert.ok(earlyEnd !== undefined, "the correction shows the End time control");
    assert.equal(earlyEnd!.invalid, true, "the End time control is marked invalid");
    assert.equal(earlyEnd!.messages.length, 1, "the End time control describes the instruction once");
    assert.equal(earlyEnd!.messages[0], "Choose an end time at or after the timer start.");
    assert.deepEqual(earlyEnd!.inlineErrors, ["Choose an end time at or after the timer start."]);
    const inlineReason = early.form.page
      .descendants(early.endGroup)
      .filter((element) => attrOf(element, "id") !== "");
    assert.equal(inlineReason.length, 1, "the End time grouping holds one inline reason");
    assert.equal(visibleText(inlineReason[0]), "Choose an end time at or after the timer start.");
    assert.deepEqual(earlyEnd!.describedBy, [attrOf(inlineReason[0], "id")], "the description targets that one element");
    assert.equal(
      early.form.page.descendants(early.form.element).filter((element) => visibleText(element) === "Choose an end time at or after the timer start.").length >= 1,
      true,
      "the instruction is visible in the form",
    );
    assert.equal(early.form.value("startedAt"), session.startedAt, "the correction retains the original session identity");
    assert.equal(early.form.value("description"), "Planning", "the correction retains the description");
    assert.equal(early.form.value("endDate"), "2026-12-18", "the correction retains the end date");
    assert.equal(early.form.value("endTime"), "08:59", "the correction retains the submitted end time");
    assert.equal(JSON.stringify(store.snapshot()), before, "the refusal changes nothing");
    assert.equal(store.snapshot().runningTimer!.startedAt, session.startedAt, "the session is still running");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const submitted = { ...early.form.values, endTime: "10:01" };
    const tooLate = await send(base, {
      method: "POST",
      path: early.action,
      form: submitted,
    });
    assert.equal(tooLate.status, 400, "an end after the current instant is refused");
    const late = stopCorrectionOf(tooLate.body);
    assert.equal(late.form.alert, "Choose an end time at or before the current time.");
    assert.deepEqual(late.form.alertItems, ["Choose an end time at or before the current time."]);
    const lateEnd = late.form.visible("endTime");
    assert.ok(lateEnd !== undefined);
    assert.equal(lateEnd!.invalid, true, "the End time control is marked invalid");
    assert.equal(lateEnd!.messages[0], "Choose an end time at or before the current time.");
    assert.deepEqual(lateEnd!.inlineErrors, ["Choose an end time at or before the current time."]);
    assert.equal(lateEnd!.describedBy.length, 1, "the End time description has one unique target");
    assert.equal(late.form.value("endDate"), "2026-12-18", "the corrected end date is retained");
    assert.equal(late.form.value("endTime"), "10:01", "the refused end time is retained for correction");
    assert.equal(late.form.value("startedAt"), session.startedAt);
    assert.equal(late.form.value("description"), "Planning");
    assert.equal(JSON.stringify(store.snapshot()), before, "the refusal changes nothing");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");

    const saved = await send(base, {
      method: "POST",
      path: late.action,
      form: { ...late.form.values, endTime: "09:30" },
    });
    assert.equal(saved.status, 303, "the corrected stop redirects");
    assert.equal(saved.headers.location, "/time/time-1", "to the saved entry page");
    assert.equal(store.snapshot().runningTimer, null, "the timer is cleared");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "one draft is saved");
    assert.equal(entries[0]!.minutes, 30, "the draft records the 30 corrected minutes");
    assert.equal(entries[0]!.description, "Planning");
    assert.equal(entries[0]!.kind, "research");
    assert.equal(entries[0]!.projectId, "project-1");
  });
});

/** One stop correction with its form and the End time field grouping. */
function stopCorrectionOf(html: string): {
  readonly form: FormPage;
  readonly action: string;
  readonly endGroup: PageElement;
} {
  const page = new Page(html);
  const forms = page.elements.filter(
    (element) =>
      element.tag === "form" &&
      attrOf(element, "action") === "/time/timer/stop" &&
      page.descendants(element).some((child) => attrOf(child, "name") === "description"),
  );
  assert.equal(forms.length, 1, "the refused stop page serves one stop correction form");
  const form = new FormPage(page, forms[0]!);
  assert.equal(form.action, "/time/timer/stop", "the refusal serves the stop correction form");
  const endGroup = page.withAttr("data-field-errors").find((element) => attrOf(element, "data-field-errors") === "endTime");
  assert.ok(endGroup !== undefined, "the End time refusal is grouped under its field");
  return { form, action: form.action, endGroup: endGroup! };
}

/** One operation's own correction form, isolated by its stable data hook. */
interface Correction {
  readonly form: FormPage;
  readonly insideDialog: boolean;
  readonly insideHeader: boolean;
}

function correctionOf(
  html: string,
  operation: "timer-pause" | "timer-resume" | "timer-start",
): Correction {
  const page = new Page(html);
  const matches = page
    .withAttr("data-time-error-form")
    .filter((element) => attrOf(element, "data-time-error-form") === operation);
  assert.equal(matches.length, 1, `the refusal serves one ${operation} correction`);
  const element: PageElement = matches[0]!;
  const form = readForm(element.outer);
  return {
    form,
    insideDialog: element.ancestors.some((ancestor) => attrOf(ancestor, "data-start-timer-dialog") !== ""),
    insideHeader: element.ancestors.some((ancestor) => ancestor.tag === "header"),
  };
}

/** The one Refresh Time link a correction form offers, as a person reads it. */
function refreshLinkOf(form: FormPage): { readonly label: string; readonly href: string } {
  const anchors = form.page.links(form.element);
  const refresh = anchors.filter((anchor) => visibleText(anchor) === "Refresh Time");
  assert.equal(refresh.length, 1, "the correction offers one Refresh Time link");
  return { label: visibleText(refresh[0]), href: refresh[0]!.href ?? "" };
}

/** The session identity the page's current-session header describes. */
function headerSession(html: string): string {
  const page = new Page(html);
  const bar = page.withAttr("data-timer")[0];
  assert.ok(bar !== undefined, "the page serves the running timer bar");
  return attrOf(bar, "data-started-at");
}
