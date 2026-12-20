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
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";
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
      "Choose an engagement for South (client-2) from Support (engagement-2), Sales (engagement-3).";
    const corrected = correctionForm(refusal.body);
    assert.equal(corrected.alert, refusalMessage, "the correction page states the refusal in the alert");
    assert.equal(corrected.alertItems.length, 0, "the refusal names no single control");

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
