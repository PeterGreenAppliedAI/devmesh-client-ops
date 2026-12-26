/**
 * D1..D3: the shared Add work item journey from the client page's Work items
 * header, through the engagement chooser and the engagement work-item form,
 * over real loopback HTTP and a real headless Chromium.
 *
 * Every example starts a fresh temporary workspace: Acme (`client-1`) owning
 * Delivery (`engagement-1`) with Alpha (`project-1`) and Beta (`project-2`),
 * and no work items. D1 drives the form and its two corrections over HTTP,
 * where an impossible state `closed-ish` can reach the server as it would
 * from a tampered request; D2 drives the native scriptless form; D3 changes
 * Project from Alpha to Beta in a live select before saving. Each save is
 * checked against the store snapshot and the rendered client, item and project
 * pages.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store, type WorkItem } from "../src/store.ts";
import {
  get,
  keepAliveTransport,
  parseForm,
  send,
  splitLink,
  submit,
  type ParsedForm,
} from "./fixtures/transcript-http.ts";
import { launchChromium, VIEWPORT_HEIGHT } from "./browser-styles.ts";
import { ClientPage } from "./client-page.ts";
import { readChooser, readForm } from "./form-page.ts";
import { visibleText } from "./page-reader.ts";
import { readRecord } from "./record-page.ts";

const roots: string[] = [];
const open: { server: { close(): Promise<void> }; store: Store }[] = [];

after(async () => {
  for (const one of open) {
    await one.server.close();
    await one.store.close();
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-work-item-creation-"));
  roots.push(dir);
  return dir;
}

/** The shared fixed clock: server-local noon on 25 December 2026. */
function fixedClock(): () => Date {
  return () => new Date(2026, 11, 25, 12, 0, 0);
}

interface App {
  readonly origin: string;
  readonly store: Store;
}

/**
 * Start the registered routes over a fresh on-disk store on an ephemeral port,
 * seed Acme, Delivery, Alpha and Beta in that order, and register the server,
 * store and directory for cleanup.
 */
async function seededApp(): Promise<App> {
  const now = fixedClock();
  const store = await openStore(tempDir(), { now });
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
  open.push({ server, store });
  await store.createClient({ name: "Acme" });
  await store.createEngagement({ clientId: "client-1", name: "Delivery", status: "active" });
  await store.createProject({ engagementId: "engagement-1", name: "Alpha", status: "active" });
  await store.createProject({ engagementId: "engagement-1", name: "Beta", status: "active" });
  return { origin: server.origin, store };
}

/** The authoritative stored work items, straight from the store snapshot. */
function itemsOf(store: Store): readonly WorkItem[] {
  return store.snapshot().items;
}

/** The scoped Add work item destination rendered inside the Work items header. */
function addWorkItemHref(html: string): string {
  const read = new ClientPage(html);
  const workItems = read.section("work-items");
  assert.ok(workItems !== undefined, "the client page draws its Work items card");
  const head = read.page.within(workItems!.element, "data-panel-head")[0];
  assert.ok(head !== undefined, "the Work items card carries its header");
  const links = read.page.links(head).filter((anchor) => visibleText(anchor) === "Add work item");
  assert.equal(links.length, 1, "the Work items header offers exactly one Add work item action");
  const href = links[0].href ?? "";
  assert.notEqual(href, "", "the Add work item action names a destination");
  return href;
}

/** The enabled submitted values of one parsed form, ready to send back. */
function enabledFields(form: ParsedForm): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, control] of form.controls) {
    if (control.enabled) fields[name] = control.value;
  }
  return fields;
}

/**
 * POST one url-encoded form over the kept-alive loopback transport, the way a
 * browser would, so a value the rendered select never offered can reach the
 * server. The transport is closed on every exit.
 */
async function postEncoded(origin: string, path: string, fields: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const transport = keepAliveTransport();
  try {
    const reply = await send(transport, origin, {
      method: "POST",
      path,
      contentType: "application/x-www-form-urlencoded",
      body: Buffer.from(new URLSearchParams(fields).toString(), "utf8"),
    });
    return { status: reply.status, headers: reply.headers, body: reply.body };
  } finally {
    transport.close();
  }
}

/** Wait for one click that navigates, paired with its completed load. */
async function followLink(page: import("playwright-core").Page, name: string): Promise<void> {
  await Promise.all([
    page.waitForNavigation({ waitUntil: "load" }),
    page.getByRole("link", { name, exact: true }).click(),
  ]);
}

/**
 * Enter the work-item form from Acme's Work items header: the Add work item
 * link opens the scoped chooser, and its Acme — Delivery choice opens the
 * engagement form. Returns the engagement form path.
 */
async function enterItemForm(page: import("playwright-core").Page, origin: string): Promise<string> {
  await page.goto(`${origin}/clients/client-1`, { waitUntil: "load" });
  await Promise.all([
    page.waitForNavigation({ waitUntil: "load" }),
    page.locator('[data-work-group="work-items"] [data-panel-head]')
      .getByRole("link", { name: "Add work item", exact: true })
      .click(),
  ]);
  assert.equal(new URL(page.url()).pathname, "/new/work-item", "the Add work item action opens the chooser");
  assert.equal(new URL(page.url()).search, "?client=client-1", "the chooser keeps the client scope");
  const chooser = readChooser(await page.content());
  const chosen = chooser.choice("Acme — Delivery");
  assert.ok(chosen !== undefined, "the chooser offers Acme — Delivery");
  await followLink(page, "Acme — Delivery");
  assert.equal(
    new URL(page.url()).pathname,
    "/engagements/engagement-1/items/new",
    "the choice opens the engagement work-item form",
  );
  return "/engagements/engagement-1/items/new";
}

describe("client work item creation", () => {
  it("D1: the Work items header action, two refused corrections and one saved question", async () => {
    const app = await seededApp();
    assert.equal(app.store.snapshot().clients[0]?.id, "client-1", "Acme is client-1");
    assert.equal(app.store.snapshot().engagements[0]?.id, "engagement-1", "Delivery is engagement-1");
    assert.equal(app.store.snapshot().projects[0]?.id, "project-1", "Alpha is project-1");
    assert.equal(app.store.snapshot().projects[1]?.id, "project-2", "Beta is project-2");
    assert.deepEqual(itemsOf(app.store), [], "the workspace starts with no work items");

    // The client page's Work items header carries the one Add work item action.
    const clientPath = "/clients/client-1";
    const client = await get(app.origin, clientPath);
    assert.equal(client.status, 200, "the client page is served");
    const addHref = addWorkItemHref(client.body);
    const chooserPath = splitLink(app.origin, clientPath, addHref).path;
    assert.equal(chooserPath, "/new/work-item?client=client-1", "the action opens the scoped chooser");

    const chooserReply = await get(app.origin, chooserPath);
    assert.equal(chooserReply.status, 200, "the chooser is served");
    const chooser = readChooser(chooserReply.body);
    const chosen = chooser.choice("Acme — Delivery");
    assert.ok(chosen !== undefined, "the chooser offers Acme — Delivery");
    const formPath = splitLink(app.origin, chooserPath, chosen.href).path;
    assert.equal(formPath, "/engagements/engagement-1/items/new", "the choice leads to the engagement work-item form");

    const formReply = await get(app.origin, formPath);
    assert.equal(formReply.status, 200, "the work-item form is served");
    const offered = readForm(formReply.body);
    assert.equal(offered.action, "/engagements/engagement-1/items/new", "the form posts to the engagement work-item target");
    assert.equal(offered.value("engagementId"), "engagement-1", "the form carries the chosen engagement");
    assert.equal(offered.submitLabel, "Create work item", "the form offers its Create work item button");
    const alpha = offered.control("projectId")?.choices.find((choice) => choice.value === "project-1");
    assert.ok(alpha !== undefined, "the offered Project select offers Alpha");
    assert.equal(alpha.label, "Alpha");

    // A whitespace-only title with an unoffered state returns 400 and names the title.
    const firstFields = enabledFields(parseForm(formReply.body));
    const firstAction = splitLink(app.origin, formPath, offered.action).path;
    const missingTitle = await postEncoded(app.origin, firstAction, {
      ...firstFields,
      title: "   ",
      kind: "question",
      state: "closed-ish",
      context: "Confirm timing",
      projectId: "project-1",
    });
    assert.equal(missingTitle.status, 400, "a blank title is refused");
    const refused = readForm(missingTitle.body);
    assert.ok(
      refused.inlineErrors("title").includes("Title is required"),
      "the title correction is shown beside the title",
    );
    assert.equal(refused.action, "/engagements/engagement-1/items/new", "the refusal stays on the engagement form");
    assert.equal(refused.value("engagementId"), "engagement-1", "the refusal keeps the chosen engagement");
    assert.deepEqual(itemsOf(app.store), [], "no item is saved after the blank-title refusal");

    // Correcting only the title returns 400 naming the state and keeps every other value.
    const second = await submit(app.origin, formPath, parseForm(missingTitle.body), { title: "Review dates" });
    assert.equal(second.status, 400, "the unoffered state is refused");
    const corrected = readForm(second.body);
    assert.ok(
      corrected.inlineErrors("state").includes("Choose a valid state"),
      "the state correction is shown beside the state",
    );
    assert.equal(corrected.action, "/engagements/engagement-1/items/new", "the second refusal keeps the same action");
    assert.equal(corrected.value("engagementId"), "engagement-1", "the second refusal keeps the same engagement");
    assert.equal(corrected.value("title"), "Review dates", "the submitted title is retained");
    assert.equal(corrected.value("kind"), "question", "the submitted kind is retained");
    assert.equal(corrected.value("state"), "closed-ish", "the rejected state is retained");
    assert.equal(corrected.value("context"), "Confirm timing", "the submitted context is retained");
    assert.equal(corrected.value("projectId"), "project-1", "the selected Alpha is retained");
    assert.deepEqual(itemsOf(app.store), [], "no item is saved after either refusal");

    // Correcting only the state saves the one item and redirects to it.
    const saved = await submit(app.origin, formPath, parseForm(second.body), { state: "open" });
    assert.equal(saved.status, 303, "the corrected save redirects");
    assert.equal(saved.headers.location, "/items/item-1", "the save redirects to the saved item");
    const items = itemsOf(app.store);
    assert.equal(items.length, 1, "exactly one item is saved");
    const item = items[0]!;
    assert.equal(item.id, "item-1");
    assert.equal(item.clientId, "client-1");
    assert.equal(item.engagementId, "engagement-1");
    assert.equal(item.projectId, "project-1", "the item belongs to Alpha");
    assert.equal(item.title, "Review dates");
    assert.equal(item.kind, "question");
    assert.equal(item.state, "open");
    assert.equal(item.context, "Confirm timing");
  });

  it("D2: with JavaScript disabled the native form refuses a blank title and saves one Review access blocker", async () => {
    const app = await seededApp();
    const browser = await launchChromium();
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 1366, height: VIEWPORT_HEIGHT },
    });
    try {
      const page = await context.newPage();
      const formPath = await enterItemForm(page, app.origin);
      const offered = readForm(await page.content());
      assert.equal(offered.action, "/engagements/engagement-1/items/new", "the work-item form posts to its own target");
      assert.equal(offered.value("engagementId"), "engagement-1", "the form carries the chosen engagement");
      assert.equal(
        new URL(page.url()).pathname,
        formPath,
        "the chooser opens the engagement work-item form",
      );

      // Choose Kind Blocker, State Open and Project Alpha through accessible controls.
      await page.getByRole("combobox", { name: "Kind" }).selectOption({ label: "Blocker" });
      await page.getByRole("combobox", { name: "State" }).selectOption({ label: "Open" });
      await page.getByRole("combobox", { name: "Project" }).selectOption({ label: "Alpha" });
      await page.getByLabel("Context").fill("Waiting for access");
      await page.getByLabel("Title").fill("   ");

      const [refused] = await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create work item" }).click(),
      ]);
      assert.equal(refused?.status(), 400, "the blank title returns 400");
      const correction = readForm(await page.content());
      assert.ok(
        correction.inlineErrors("title").includes("Title is required"),
        "the refusal states Title is required beside the title",
      );
      assert.equal(correction.value("kind"), "blocker", "the chosen kind is retained");
      assert.equal(correction.value("state"), "open", "the chosen state is retained");
      assert.equal(correction.value("projectId"), "project-1", "the chosen Alpha is retained");
      assert.equal(correction.value("context"), "Waiting for access", "the submitted context is retained");
      assert.deepEqual(itemsOf(app.store), [], "no item is saved by the refusal");

      // Changing only the title saves one open blocker whose POST redirects to it.
      await page.getByLabel("Title").fill("Review access");
      const [posted, navigated] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST"),
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create work item" }).click(),
      ]);
      assert.equal(posted.status(), 303, "the save returns a 303");
      assert.equal(posted.headers()["location"], "/items/item-1", "the save redirects to the saved item");
      assert.equal(navigated?.status(), 200, "the browser follows the redirect to a served page");
      assert.equal(new URL(page.url()).pathname, "/items/item-1", "the browser opens the served item destination");

      const items = itemsOf(app.store);
      assert.equal(items.length, 1, "exactly one item is saved");
      const item = items[0]!;
      assert.equal(item.id, "item-1");
      assert.equal(item.clientId, "client-1", "the item belongs to client-1");
      assert.equal(item.engagementId, "engagement-1", "the item belongs to engagement-1");
      assert.equal(item.projectId, "project-1", "the item belongs to Alpha");
      assert.equal(item.title, "Review access");
      assert.equal(item.kind, "blocker");
      assert.equal(item.state, "open");
      assert.equal(item.context, "Waiting for access");

      // Acme's client page lists Review access once under Open blockers.
      const clientReply = await get(app.origin, "/clients/client-1");
      assert.equal(clientReply.status, 200, "Acme's client page is served after saving");
      const clientRead = new ClientPage(clientReply.body);
      const blockers = clientRead.section("open-blockers");
      assert.ok(blockers !== undefined, "Acme's client page draws the Open blockers card");
      assert.equal(blockers!.title, "Open blockers", "the card is headed Open blockers");
      const rows = blockers!.rows;
      assert.deepEqual(rows.map((row) => row.id), ["item-1"], "Open blockers lists the saved item once");
      assert.equal(rows[0]!.title, "Review access", "Open blockers shows the saved title");
      assert.equal(rows[0]!.href, "/items/item-1", "Open blockers links to the saved item");
    } finally {
      await context.close();
      await browser.close();
    }
  });

  it("D3: choosing Alpha then Beta before saving stores the question under Beta", async () => {
    const app = await seededApp();
    const browser = await launchChromium();
    const context = await browser.newContext({ viewport: { width: 1366, height: VIEWPORT_HEIGHT } });
    try {
      const page = await context.newPage();
      await enterItemForm(page, app.origin);
      const offered = readForm(await page.content());
      assert.deepEqual(
        offered.control("projectId")?.choices.map((choice) => [choice.value, choice.label]),
        [
          ["", "(no project)"],
          ["project-1", "Alpha"],
          ["project-2", "Beta"],
        ],
        "the Project select offers no project, Alpha and Beta",
      );

      await page.getByLabel("Title").fill("Choose supplier");
      await page.getByRole("combobox", { name: "Kind" }).selectOption({ label: "Question" });
      await page.getByRole("combobox", { name: "State" }).selectOption({ label: "Open" });
      await page.getByLabel("Context").fill("Compare bids");
      const project = page.getByRole("combobox", { name: "Project" });
      await project.selectOption("project-1");
      assert.equal(await project.inputValue(), "project-1", "the live select shows Alpha after choosing it");
      await project.selectOption("project-2");
      assert.equal(await project.inputValue(), "project-2", "the live select shows Beta after changing it");

      const [posted, navigated] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST"),
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create work item" }).click(),
      ]);
      assert.equal(posted.status(), 303, "the save returns a 303");
      assert.equal(posted.headers()["location"], "/items/item-1", "the save redirects to the saved item");
      assert.equal(navigated?.status(), 200, "the browser follows the redirect to a served page");
      assert.equal(new URL(page.url()).pathname, "/items/item-1", "the browser opens the served item destination");

      const items = itemsOf(app.store);
      assert.equal(items.length, 1, "exactly one item is saved");
      const item = items[0]!;
      assert.equal(item.id, "item-1");
      assert.equal(item.clientId, "client-1", "the item belongs to client-1");
      assert.equal(item.engagementId, "engagement-1", "the item belongs to engagement-1");
      assert.equal(item.projectId, "project-2", "the item belongs to Beta");
      assert.equal(item.title, "Choose supplier");
      assert.equal(item.kind, "question");
      assert.equal(item.state, "open");
      assert.equal(item.context, "Compare bids");

      // Acme's Work items card lists Choose supplier once under Open questions.
      const clientReply = await get(app.origin, "/clients/client-1");
      assert.equal(clientReply.status, 200, "Acme's client page is served after saving");
      const clientRead = new ClientPage(clientReply.body);
      const questions = clientRead
        .categoriesIn(clientRead.section("work-items"))
        .find((group) => group.key === "open-questions");
      assert.ok(questions !== undefined, "the Work items card draws the Open questions category");
      assert.equal(questions!.title, "Open questions", "the category is headed Open questions");
      const questionRows = questions!.rows;
      assert.deepEqual(questionRows.map((row) => row.id), ["item-1"], "Open questions lists the saved item once");
      assert.equal(questionRows[0]!.title, "Choose supplier", "the category shows the saved title");
      assert.equal(questionRows[0]!.href, "/items/item-1", "the category links to the saved item");

      // Beta's project page lists the item once; Alpha's lists it none of the time.
      const betaReply = await get(app.origin, "/projects/project-2");
      assert.equal(betaReply.status, 200, "Beta's project page is served");
      const betaRows = readRecord(betaReply.body)
        .section("Work")
        .rows.filter((row) => row.detailHref === "/items/item-1");
      assert.equal(betaRows.length, 1, "Beta's Work panel lists the saved item once");
      assert.equal(betaRows[0]!.title, "Choose supplier", "Beta's row shows the saved title");

      const alphaReply = await get(app.origin, "/projects/project-1");
      assert.equal(alphaReply.status, 200, "Alpha's project page is served");
      const alphaRows = readRecord(alphaReply.body)
        .section("Work")
        .rows.filter((row) => row.detailHref === "/items/item-1");
      assert.equal(alphaRows.length, 0, "Alpha's Work panel lists the saved item zero times");
    } finally {
      await context.close();
      await browser.close();
    }
  });
});
