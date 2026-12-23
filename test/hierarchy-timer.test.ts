/**
 * D3: the client hero and the project header carry the shared scoped Start
 * timer. Starting a timer from the client form on Support, advancing the
 * controlled clock ten minutes, and then starting from the project form saves
 * the Support session as a ten-minute research draft and starts the replacement
 * on the project's own client and engagement. The assertions read the rendered
 * forms the pages actually serve and the store after the posted submissions, so
 * removing the project dialog while keeping its trigger and editor script makes
 * the project half of the case fail.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ClientPage } from "./client-page.ts";
import { readForm, type FormPage } from "./form-page.ts";
import { readRecord } from "./record-page.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hierarchy-timer-"));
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
  readonly at: (hour: number, minute: number) => void;
}

function controlledClock(): Clock {
  let instant = Date.UTC(2026, 11, 18, 9, 0);
  return {
    now: () => new Date(instant),
    at: (hour: number, minute: number) => {
      instant = Date.UTC(2026, 11, 18, hour, minute);
    },
  };
}

async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  stores.push(store);
  const routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

/**
 * The one Start timer dialog form of a page, read through the same form reader
 * the rest of the suite uses: the page must serve the dialog, the form must
 * post to the guarded timer-start target, and the values selected or hidden in
 * it are the ones a submission carries.
 */
function timerForm(body: string, label: string): FormPage {
  const at = body.indexOf("data-start-timer-dialog");
  assert.ok(at >= 0, `${label} serves its scoped Start timer dialog`);
  const open = body.indexOf("<form", at);
  const close = body.indexOf("</form>", open);
  assert.ok(open >= 0 && close > open, `${label}'s dialog carries its submitted form`);
  const form = readForm(`<main>${body.slice(open, close + "</form>".length)}</main>`);
  assert.equal(form.action, "/time/timer/start", `${label}'s dialog posts to the timer-start target`);
  assert.equal(form.method, "post", `${label}'s dialog submits by post`);
  assert.equal(form.value("kind"), "research", `${label}'s dialog defaults to research`);
  assert.ok(form.visible("clientId") !== undefined, `${label}'s dialog offers the shared client placement control`);
  assert.ok(form.visible("engagementId") !== undefined, `${label}'s dialog offers the shared engagement placement control`);
  assert.ok(form.visible("projectId") !== undefined, `${label}'s dialog offers the shared project placement control`);
  return form;
}

/** The option values one placement select offers, as a person reads them. */
function choicesOf(form: FormPage, name: string): readonly string[] {
  const control = form.visible(name);
  assert.ok(control !== undefined, `the dialog offers the ${name} placement select`);
  return control.choices.filter((option) => option.value !== "").map((option) => option.value);
}

async function seed(store: Store): Promise<{ buildId: string; supportId: string }> {
  await store.createClient({ name: "Northwind" });
  const build = await store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
  const support = await store.createEngagement({ clientId: "client-1", name: "Support", status: "active" });
  await store.createProject({ engagementId: build.id, name: "Rollout", status: "active" });
  return { buildId: build.id, supportId: support.id };
}

describe("hierarchy timer D3: client and project Start timer forms", () => {
  it("starts Support research from the client, advances ten minutes and saves the draft when the project form starts", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    const { buildId, supportId } = await seed(store);

    // The client hero carries the shared play trigger and the scoped dialog.
    const clientPage = await send(base, { path: "/clients/client-1" });
    assert.equal(clientPage.status, 200);
    assert.deepEqual(
      new ClientPage(clientPage.body).header!.actions.map((action) => action.label),
      ["Start timer", "Edit client"],
      "the client hero offers Start timer then Edit client",
    );
    const clientForm = timerForm(clientPage.body, "the client page");
    assert.equal(clientForm.value("clientId"), "client-1", "the client page preselects client-1");
    assert.equal(clientForm.value("engagementId"), "", "the client page preselects neither engagement");
    assert.equal(clientForm.value("projectId"), "", "the client page preselects no project");
    assert.deepEqual(
      [...choicesOf(clientForm, "engagementId")].sort(),
      [supportId, buildId].sort(),
      "the client page offers both visible engagements",
    );

    // Submit the client form's own values with Support chosen: a research
    // timer starts on Support at the controlled instant.
    const supportStart = await send(base, {
      method: "POST",
      path: clientForm.action,
      form: { ...clientForm.values, engagementId: supportId, note: "Support call" },
    });
    assert.equal(supportStart.status, 303, "the client form's submission redirects");
    const first = store.snapshot().runningTimer;
    assert.ok(first !== null, "the client form started a timer");
    assert.equal(first!.clientId, "client-1");
    assert.equal(first!.engagementId, supportId, "the Support engagement is the started placement");
    assert.equal(first!.projectId, undefined, "no project was chosen for the Support timer");
    assert.equal(first!.kind, "research", "the dialog's default kind is research");
    assert.equal(first!.startedAt, "2026-12-18T09:00:00.000Z", "the timer started at the controlled instant");

    // Ten minutes later the project page opens its own scoped dialog on the
    // project's stored client and engagement, with the replacement warning over
    // the running Support session.
    clock.at(9, 10);
    const projectPage = await send(base, { path: "/projects/project-1" });
    assert.equal(projectPage.status, 200);
    const projectRecord = readRecord(projectPage.body);
    assert.deepEqual(
      projectRecord.summaryActions().map((action) => action.label),
      ["Start timer", "Edit project"],
      "the project header offers Start timer then Edit project",
    );
    const projectForm = timerForm(projectPage.body, "the project page");
    assert.equal(projectForm.value("clientId"), "client-1", "the project page preselects its stored client");
    assert.equal(projectForm.value("engagementId"), buildId, "the project page preselects Build");
    assert.equal(projectForm.value("projectId"), "project-1", "the project page preselects project-1");
    assert.match(projectPage.body, /data-replacement-warning/, "the project dialog warns that a running session will be replaced");
    assert.ok(
      projectPage.body.includes("Starting a new timer saves the current 10 minutes of research as a draft."),
      "the warning states the paused-adjusted ten-minute Support draft",
    );
    assert.equal(projectForm.value("startedAt"), "2026-12-18T09:00:00.000Z", "the dialog carries the running session's canonical identity");

    // Submitting the project form's own values replaces the Support session at
    // 09:10: the ten-minute Support research session is stored as one draft and
    // the replacement timer carries project-1's own client and engagement chain.
    const projectStart = await send(base, {
      method: "POST",
      path: projectForm.action,
      form: projectForm.values,
    });
    assert.equal(projectStart.status, 303, "the project form's submission redirects");
    const replacement = store.snapshot().runningTimer;
    assert.ok(replacement !== null, "the replacement timer is stored");
    assert.equal(replacement!.clientId, "client-1", "the replacement keeps the client the project form submitted");
    assert.equal(replacement!.engagementId, buildId, "the replacement carries the project's Build engagement");
    assert.equal(replacement!.projectId, "project-1", "the replacement carries project-1");
    assert.equal(replacement!.kind, "research");
    assert.equal(replacement!.startedAt, "2026-12-18T09:10:00.000Z", "the replacement started at the advanced instant");
    assert.notEqual(replacement!.engagementId, supportId, "the replacement moved off the Support engagement");

    const drafts = (store.snapshot().timeEntries ?? []).filter((entry) => entry.source === "timer");
    assert.equal(drafts.length, 1, "the replaced session is saved as exactly one draft");
    const draft = drafts[0]!;
    assert.equal(draft.state, "draft", "the replaced session is a draft");
    assert.equal(draft.clientId, "client-1");
    assert.equal(draft.engagementId, supportId, "the draft keeps the Support engagement it started on");
    assert.equal(draft.projectId, undefined, "the draft keeps its projectless placement");
    assert.equal(draft.kind, "research", "the draft keeps the research kind");
    assert.equal(draft.minutes, 10, "the draft records the ten advanced minutes");
    assert.equal(draft.description, "Support call", "the draft keeps the submitted note");
    assert.equal(draft.startedAt, "2026-12-18T09:00:00.000Z");
    assert.equal(draft.endedAt, "2026-12-18T09:10:00.000Z");

    // Both pages still serve their own scoped trigger and dialog after the
    // replacement, and the project page's trigger opens its own dialog.
    const afterClient = await send(base, { path: "/clients/client-1" });
    assert.equal(afterClient.status, 200);
    assert.ok(afterClient.body.includes('data-start-timer-trigger="client-client-1"'), "the client hero keeps its trigger");
    assert.ok(afterClient.body.includes('data-start-timer-dialog="client-client-1"'), "the client page keeps its dialog");
    const afterProject = await send(base, { path: "/projects/project-1" });
    assert.equal(afterProject.status, 200);
    assert.ok(afterProject.body.includes("data-start-timer-trigger"), "the project header keeps its trigger");
    assert.ok(afterProject.body.includes("data-start-timer-dialog"), "the project page keeps its dialog");
  });

  it("withholds the client and project timer triggers and dialogs for archived ancestry while keeping Edit", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await store.setArchived("client", "client-1", true);

    const clientPage = await send(base, { path: "/clients/client-1" });
    assert.equal(clientPage.status, 200);
    assert.deepEqual(
      new ClientPage(clientPage.body).header!.actions.map((action) => action.label),
      ["Edit client"],
      "an archived client keeps only its Edit client anchor",
    );
    assert.ok(!clientPage.body.includes("data-start-timer-dialog"), "no client timer dialog is served");
    assert.ok(!clientPage.body.includes("data-start-timer-trigger"), "no client timer trigger is served");

    const projectPage = await send(base, { path: "/projects/project-1" });
    assert.equal(projectPage.status, 200);
    assert.deepEqual(
      readRecord(projectPage.body).summaryActions().map((action) => action.label),
      ["Edit project"],
      "a project beneath an archived client keeps only its Edit project anchor",
    );
    assert.ok(!projectPage.body.includes("data-start-timer-dialog"), "no project timer dialog is served");
  });

  it("D2: starting Survey from the client form at the inherited rate, raising the client to 130 and stopping at 10:00 prices the draft at 130 and renders $130.00 on the review page", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
    const survey = await store.createEngagement({ clientId: "client-1", name: "Survey", roundingRule: "none" });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 80, roundingRule: "none" });

    const clientPage = await send(base, { path: "/clients/client-1" });
    assert.equal(clientPage.status, 200);
    const clientForm = timerForm(clientPage.body, "the client page");
    assert.ok(clientPage.body.includes("Client rate"), "the server-rendered dialog explains the inherited source");
    assert.ok(
      clientPage.body.includes("data-rate-source-kind=\"client\""),
      "the Survey option carries the client rate source kind before browser initialization",
    );

    const start = await send(base, {
      method: "POST",
      path: clientForm.action,
      form: { ...clientForm.values, engagementId: survey.id, note: "Survey", startedAt: "" },
    });
    assert.equal(start.status, 303, "the Survey form redirects after starting");
    const running = store.snapshot().runningTimer!;
    assert.equal(running.engagementId, survey.id);
    assert.equal(running.startedAt, "2026-12-18T09:00:00.000Z", "started at the controlled 09:00");

    await store.updateClient("client-1", { hourlyRate: 130 });
    clock.at(10, 0);
    const stopped = await send(base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt: running.startedAt, description: "Survey" },
    });
    assert.equal(stopped.status, 303, "the stop redirects");
    assert.equal(stopped.headers.location, "/time/time-1", "the stop opens the committed entry's page");
    const draft = (store.snapshot().timeEntries ?? []).find((entry) => entry.source === "timer")!;
    assert.equal(draft.state, "draft");
    assert.equal(draft.minutes, 60, "one hour at the controlled stop");
    assert.equal(draft.rate, 130, "the stop resolves the current client rate, not the dialog's opening price");
    assert.equal(draft.amount, 130, "the draft amount is the merged 130 rate for one hour");
    const review = await send(base, { path: "/time/time-1" });
    assert.equal(review.status, 200, "the draft has a reviewable page");
    assert.ok(review.body.includes("$130.00"), "the review page shows the authoritative amount");
  });
});
