/**
 * D1..D3: the shared Add task journey from Due's single action through the
 * engagement chooser and the engagement task form, over real loopback HTTP and
 * a real headless Chromium at a fixed local clock.
 *
 * Every example starts a fresh temporary workspace: Acme (`client-1`) owning
 * Delivery (`engagement-1`) with Alpha (`project-1`) and Beta (`project-2`),
 * no tasks, and server-local noon on 25 December 2026. D1 drives the form and
 * its two corrections over HTTP, where an impossible `2026-12-32` date can be
 * submitted as a browser's date input would refuse it; D2 drives the native
 * scriptless form; D3 changes Project from Alpha to Beta in a live select
 * before saving. Each save is checked against the store snapshot and the real
 * rendered Home and Due pages.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store, type Task } from "../src/store.ts";
import { get, parseForm, splitLink, submit } from "./fixtures/transcript-http.ts";
import { launchChromium, VIEWPORT_HEIGHT } from "./browser-styles.ts";
import { readDue } from "./collection-page.ts";
import { readChooser, readForm } from "./form-page.ts";
import { homeCard, homeGroupOf, homeIdsOf, homeRange, homeRowsOf, homeText, readHome } from "./home-groups.ts";
import { visibleText } from "./page-reader.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "due-task-creation-"));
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

/** The authoritative stored tasks, straight from the store snapshot. */
function tasksOf(store: Store): readonly Task[] {
  return store.snapshot().tasks;
}

/** Fill the task form's Title, Owner and Due date controls in the browser. */
async function fillTaskForm(
  page: import("playwright-core").Page,
  values: { readonly title: string; readonly owner: string; readonly dueDate: string },
): Promise<void> {
  await page.locator('input[name="title"]').fill(values.title);
  await page.locator('input[name="owner"]').fill(values.owner);
  await page.locator('input[name="dueDate"]').fill(values.dueDate);
}

describe("due task creation", () => {
  it("D1: Due's Add task action, refused corrections and one saved Review task", async () => {
    const app = await seededApp();
    assert.equal(app.store.snapshot().clients[0]?.id, "client-1", "Acme is client-1");
    assert.equal(app.store.snapshot().engagements[0]?.id, "engagement-1", "Delivery is engagement-1");
    assert.equal(app.store.snapshot().projects[0]?.id, "project-1", "Alpha is project-1");
    assert.equal(app.store.snapshot().projects[1]?.id, "project-2", "Beta is project-2");
    assert.deepEqual(tasksOf(app.store), [], "the workspace starts with no tasks");

    // From the scoped Due page, the one Add task action opens the chooser whose
    // Acme — Delivery choice opens the engagement task form.
    const duePath = "/due?client=client-1";
    const due = await get(app.origin, duePath);
    assert.equal(due.status, 200, "the scoped Due page is served");
    const duePage = readDue(due.body);
    assert.deepEqual(
      duePage.taskActions.map((action) => action.href),
      ["/new/task?client=client-1"],
      "Due offers exactly its one scoped Add task action",
    );
    const chooserPath = splitLink(app.origin, duePath, duePage.taskActions[0]!.href).path;
    const chooserReply = await get(app.origin, chooserPath);
    assert.equal(chooserReply.status, 200, "the chooser is served");
    const chooser = readChooser(chooserReply.body);
    const chosen = chooser.choice("Acme — Delivery");
    assert.ok(chosen !== undefined, "the chooser offers Acme — Delivery");
    const formPath = splitLink(app.origin, chooserPath, chosen.href).path;
    assert.equal(formPath, "/engagements/engagement-1/tasks/new", "the choice leads to the engagement task form");

    const formReply = await get(app.origin, formPath);
    assert.equal(formReply.status, 200, "the task form is served");
    const form = readForm(formReply.body);
    assert.equal(form.action, "/engagements/engagement-1/tasks/new", "the form posts to the engagement task target");
    assert.equal(form.value("engagementId"), "engagement-1", "the form carries the chosen engagement");
    assert.equal(form.value("status"), "open", "the form offers open status");
    assert.equal(form.value("priority"), "normal", "the form offers normal priority");
    const alpha = form.control("projectId")?.choices.find((choice) => choice.value === "project-1");
    assert.ok(alpha !== undefined, "the offered Project select offers Alpha");
    assert.equal(alpha.label, "Alpha");

    // A whitespace-only title with an impossible date returns 400 and names the title.
    const missingTitle = await submit(app.origin, formPath, parseForm(formReply.body), {
      title: "   ",
      owner: "Sam",
      projectId: "project-1",
      dueDate: "2026-12-32",
    });
    assert.equal(missingTitle.status, 400, "a blank title is refused");
    const refused = readForm(missingTitle.body);
    assert.ok(refused.inlineErrors("title").includes("Title is required"), "the title correction is shown beside the title");
    assert.deepEqual(tasksOf(app.store), [], "no task is saved after the blank-title refusal");

    // Correcting only the title returns 400 naming the due date and keeps every other value.
    const second = await submit(app.origin, formPath, parseForm(missingTitle.body), { title: "Review" });
    assert.equal(second.status, 400, "the impossible due date is refused");
    const corrected = readForm(second.body);
    assert.ok(
      corrected.inlineErrors("dueDate").includes("Enter a valid date for due date"),
      "the due-date correction is shown beside the due date",
    );
    assert.equal(corrected.value("title"), "Review", "the submitted title is retained");
    assert.equal(corrected.value("owner"), "Sam", "the submitted owner is retained");
    assert.equal(corrected.value("projectId"), "project-1", "the selected Alpha is retained");
    assert.equal(corrected.value("dueDate"), "2026-12-32", "the submitted date is retained");
    assert.deepEqual(tasksOf(app.store), [], "no task is saved after either refusal");

    // Correcting only the due date saves the one task and redirects to it.
    const saved = await submit(app.origin, formPath, parseForm(second.body), { dueDate: "2027-01-01" });
    assert.equal(saved.status, 303, "the corrected save redirects");
    assert.equal(saved.headers.location, "/tasks/task-1", "the save redirects to the saved task");
    const tasks = tasksOf(app.store);
    assert.equal(tasks.length, 1, "exactly one task is saved");
    const task = tasks[0]!;
    assert.equal(task.id, "task-1");
    assert.equal(task.clientId, "client-1");
    assert.equal(task.engagementId, "engagement-1");
    assert.equal(task.projectId, "project-1", "the task belongs to Alpha");
    assert.equal(task.title, "Review");
    assert.equal(task.owner, "Sam");
    assert.equal(task.status, "open");
    assert.equal(task.priority, "normal");
    assert.equal(task.dueDate, "2027-01-01");

    // Home and Due agree: Review appears once under Due soon for the seven-day window.
    const homeReply = await get(app.origin, "/");
    assert.equal(homeReply.status, 200, "Home is served after saving");
    const home = readHome(homeReply.body);
    assert.equal(homeGroupOf(home, "Tasks due soon")?.heading, "Due soon", "Home shows the Due soon heading");
    const homeRows = homeRowsOf(home, "Tasks due soon");
    assert.deepEqual(homeRows.map((row) => row.id), ["task-1"], "Home lists Review once under Due soon");
    assert.equal(homeText(homeRows[0]!, "title"), "Review", "Home shows the saved title");
    assert.equal(homeRange(home, "Tasks due soon").text, "25 Dec 2026 – 1 Jan 2027", "Home states the seven-day window");
    assert.deepEqual(
      homeRange(home, "Tasks due soon").days,
      ["2026-12-25", "2027-01-01"],
      "the Home agenda caption names both endpoint days",
    );
    const homeTile = homeCard(home, "due");
    assert.ok(homeTile !== undefined, "Home draws its due soon tile");
    assert.equal(homeTile.label, "Due soon", "the tile reads the shared Due soon label");
    assert.equal(homeTile.count, 1, "the tile counts the one saved task");
    assert.equal(
      homeTile.hint,
      "0 due today \u00b7 25 Dec 2026 – 1 Jan 2027",
      "the tile prints the zero-today hint and the full rolling window",
    );
    assert.deepEqual(homeTile.rangeDays, ["2026-12-25", "2027-01-01"], "the tile marks both endpoint days");

    const dueAfter = await get(app.origin, "/due");
    assert.equal(dueAfter.status, 200, "the unfiltered Due page is served after saving");
    const dueRead = readDue(dueAfter.body);
    const group = dueRead.group("Due soon");
    assert.ok(group !== undefined, "Due draws its Due soon group");
    assert.equal(group.title, "Due soon", "the group heading reads Due soon");
    assert.deepEqual(group.rows.map((row) => row.id), ["task-1"], "Due soon lists Review once");
    assert.equal(group.row("task-1")?.title, "Review", "Due shows the saved title");
    assert.equal(group.range, "25 Dec 2026 – 1 Jan 2027", "Due states the same seven-day window");
    assert.deepEqual(group.days, ["2026-12-25", "2027-01-01"], "the Due group caption names both endpoint days");
    assert.equal(group.printedCount, "1", "the Due group counts the one saved task");
    assert.deepEqual(dueRead.idsOf("Overdue"), [], "nothing is overdue");

    const calendar = dueRead.calendar;
    assert.equal(calendar.heading, "Due soon", "the calendar is headed Due soon");
    assert.equal(calendar.range, "25 Dec 2026 – 1 Jan 2027", "the calendar states the same window");
    assert.deepEqual(calendar.rangeDays, ["2026-12-25", "2027-01-01"], "the calendar caption names both endpoints");
    assert.equal(calendar.total, "1 task due", "the calendar counts one task");
    assert.equal(calendar.dueToday, "0 due today", "nothing is due on the reference day");
    assert.deepEqual(
      calendar.days.filter((tile) => tile.marker).map((tile) => tile.date),
      ["2027-01-01"],
      "the calendar marks exactly the one occupied date",
    );
    assert.deepEqual(
      calendar.days.filter((tile) => tile.tasks > 0).map((tile) => [tile.date, tile.tasks]),
      [["2027-01-01", 1]],
      "the one marked date carries one task",
    );

    const savedRow = dueRead.row("task-1");
    assert.ok(savedRow !== undefined, "the saved task has a Due row");
    const savedDeadline = dueRead.page.within(savedRow.element, "data-deadline")[0];
    assert.equal(visibleText(savedDeadline), "In 7 days", "the row reads In 7 days beside its date");
  });

  it("D2: with JavaScript disabled the native form refuses a blank title and saves one Call task due today", async () => {
    const app = await seededApp();
    const browser = await launchChromium();
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 1366, height: VIEWPORT_HEIGHT },
    });
    try {
      const page = await context.newPage();

      // The empty Home tile: Due soon with count 0 and the year-crossing window.
      await page.goto(new URL("/", app.origin).href, { waitUntil: "load" });
      const homeEmpty = readHome(await page.content());
      const emptyTile = homeCard(homeEmpty, "due");
      assert.ok(emptyTile !== undefined, "Home draws its due soon tile");
      assert.equal(emptyTile.label, "Due soon", "the empty tile reads Due soon");
      assert.equal(emptyTile.count, 0, "the empty tile counts nothing");
      assert.equal(
        emptyTile.hint,
        "0 due today \u00b7 25 Dec 2026 – 1 Jan 2027",
        "the empty tile prints the zero-today hint and the year-crossing window",
      );
      assert.equal(emptyTile.rangeText, "25 Dec 2026 – 1 Jan 2027", "the empty tile states the window");
      assert.deepEqual(emptyTile.rangeDays, ["2026-12-25", "2027-01-01"], "the tile marks both endpoint days");

      await page.goto(new URL("/due", app.origin).href, { waitUntil: "load" });
      const initial = readDue(await page.content());
      assert.deepEqual(
        initial.taskActions.map((action) => action.href),
        ["/new/task"],
        "Due offers exactly its one Add task action",
      );
      assert.equal(initial.calendar.heading, "Due soon", "the empty calendar is headed Due soon");
      assert.equal(initial.calendar.range, "25 Dec 2026 – 1 Jan 2027", "the empty calendar states the window");
      assert.deepEqual(
        initial.calendar.rangeDays,
        ["2026-12-25", "2027-01-01"],
        "the empty calendar caption names both endpoint days",
      );
      assert.equal(initial.calendar.total, "0 tasks due", "the empty calendar counts nothing");
      assert.equal(initial.calendar.dueToday, "0 due today", "the empty calendar counts nothing today");
      assert.deepEqual(
        initial.calendar.days.filter((tile) => tile.marker || tile.tasks > 0),
        [],
        "the empty calendar marks no date",
      );
      const emptyGroup = initial.group("Due soon");
      assert.ok(emptyGroup !== undefined, "Due draws its empty Due soon group");
      assert.equal(
        emptyGroup.guidance,
        "No tasks are due in this range for this filter.",
        "the empty group states its own guidance",
      );

      // Follow the single action to /new/task, then the Acme — Delivery choice.
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("link", { name: "Add task" }).click(),
      ]);
      assert.equal(new URL(page.url()).pathname, "/new/task", "the Add task action opens the chooser");
      const chooser = readChooser(await page.content());
      const chosen = chooser.choice("Acme — Delivery");
      assert.ok(chosen !== undefined, "the chooser offers Acme — Delivery");
      assert.equal(chosen.href, "/engagements/engagement-1/tasks/new", "the choice names the task form");
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("link", { name: "Acme — Delivery" }).click(),
      ]);
      assert.equal(
        new URL(page.url()).pathname,
        "/engagements/engagement-1/tasks/new",
        "the choice opens the engagement task form",
      );
      const offered = readForm(await page.content());
      assert.equal(offered.action, "/engagements/engagement-1/tasks/new", "the task form posts to its own target");

      // A whitespace-only title with Sam and 2026-12-25 is refused and keeps both values.
      await fillTaskForm(page, { title: "   ", owner: "Sam", dueDate: "2026-12-25" });
      const [refused] = await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create task" }).click(),
      ]);
      assert.equal(refused?.status(), 400, "the blank title returns 400");
      const correction = readForm(await page.content());
      assert.ok(
        correction.inlineErrors("title").includes("Title is required"),
        "the refusal states Title is required beside the title",
      );
      assert.equal(correction.value("owner"), "Sam", "the owner is retained");
      assert.equal(correction.value("dueDate"), "2026-12-25", "the due date is retained");
      assert.deepEqual(tasksOf(app.store), [], "no task is saved by the refusal");

      // Changing only the title saves one task whose POST redirects to it.
      await page.locator('input[name="title"]').fill("Call");
      const [posted, navigated] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST"),
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create task" }).click(),
      ]);
      assert.equal(posted.status(), 303, "the save returns a 303");
      assert.equal(posted.headers()["location"], "/tasks/task-1", "the save redirects to the saved task");
      assert.equal(navigated?.status(), 200, "the browser follows the redirect to a served page");

      const tasks = tasksOf(app.store);
      assert.equal(tasks.length, 1, "exactly one task is saved");
      assert.equal(tasks[0]!.id, "task-1");
      assert.equal(tasks[0]!.title, "Call");
      assert.equal(tasks[0]!.owner, "Sam");
      assert.equal(tasks[0]!.status, "open");
      assert.equal(tasks[0]!.priority, "normal");
      assert.equal(tasks[0]!.dueDate, "2026-12-25");
      assert.equal(tasks[0]!.projectId, undefined, "the Call task belongs to no project");

      // Reloading Due and Home shows the one task due today on both pages.
      await page.goto(new URL("/due", app.origin).href, { waitUntil: "load" });
      const due = readDue(await page.content());
      const group = due.group("Due soon");
      assert.ok(group !== undefined, "Due draws its Due soon group");
      assert.equal(group.printedCount, "1", "Due soon counts one task");
      assert.equal(group.range, "25 Dec 2026 – 1 Jan 2027", "the Due group states the year-crossing window");
      assert.deepEqual(group.days, ["2026-12-25", "2027-01-01"], "the Due group caption names both endpoints");
      assert.equal(due.calendar.heading, "Due soon", "the calendar is headed Due soon");
      assert.equal(due.calendar.range, "25 Dec 2026 – 1 Jan 2027", "the calendar states the same window");
      assert.deepEqual(due.calendar.rangeDays, ["2026-12-25", "2027-01-01"], "the calendar caption names both endpoints");
      assert.equal(due.calendar.total, "1 task due", "the calendar counts one task");
      assert.equal(due.calendar.dueToday, "1 due today", "the calendar counts one task due today");
      assert.deepEqual(
        due.calendar.days.filter((tile) => tile.marker).map((tile) => tile.date),
        ["2026-12-25"],
        "the calendar marks exactly one date",
      );
      assert.deepEqual(
        due.calendar.days.filter((tile) => tile.tasks > 0).map((tile) => [tile.date, tile.tasks]),
        [["2026-12-25", 1]],
        "the one marked date carries one task",
      );
      assert.deepEqual(due.idsOf("Due soon"), ["task-1"], "Due soon lists Call once");
      const row = group.row("task-1");
      assert.ok(row !== undefined, "Due soon draws the saved Call task");
      assert.equal(row.title, "Call", "the row shows the saved title");
      const deadline = due.page.within(row.element, "data-deadline")[0];
      assert.equal(visibleText(deadline), "Today", "the row reads Today beside its date");
      assert.equal(row.date, "Fri 25 Dec 2026", "the row shows the saved date words");

      await page.goto(new URL("/", app.origin).href, { waitUntil: "load" });
      const homeSaved = readHome(await page.content());
      const savedTile = homeCard(homeSaved, "due");
      assert.ok(savedTile !== undefined, "Home draws its due soon tile");
      assert.equal(savedTile.label, "Due soon", "the saved tile reads Due soon");
      assert.equal(savedTile.count, 1, "the saved tile counts the one task");
      assert.equal(savedTile.hint, "1 due today \u00b7 25 Dec 2026 – 1 Jan 2027", "the saved tile prints its subtotal and window");
      assert.equal(savedTile.rangeText, "25 Dec 2026 – 1 Jan 2027", "the saved tile states the window");
      assert.deepEqual(savedTile.rangeDays, ["2026-12-25", "2027-01-01"], "the saved tile marks both endpoint days");
      assert.equal(homeGroupOf(homeSaved, "Tasks due soon")?.heading, "Due soon", "Home shows the Due soon heading");
      assert.deepEqual(homeIdsOf(homeSaved, "Tasks due soon"), ["task-1"], "Home lists Call once under Due soon");
      assert.deepEqual(
        homeRowsOf(homeSaved, "Tasks due soon").map((item) => homeText(item, "title")),
        ["Call"],
        "Home shows the saved Call title once",
      );
      assert.equal(homeRange(homeSaved, "Tasks due soon").text, "25 Dec 2026 – 1 Jan 2027", "Home states the window");
      assert.deepEqual(homeRange(homeSaved, "Tasks due soon").days, ["2026-12-25", "2027-01-01"], "the Home agenda caption names both endpoints");
    } finally {
      await context.close();
      await browser.close();
    }
  });

  it("D3: choosing Alpha then Beta before saving stores the task under Beta", async () => {
    const app = await seededApp();
    const browser = await launchChromium();
    const context = await browser.newContext({ viewport: { width: 1366, height: VIEWPORT_HEIGHT } });
    try {
      const page = await context.newPage();
      await page.goto(`${app.origin}/due?client=client-1`, { waitUntil: "load" });
      const initial = readDue(await page.content());
      const overdue = initial.group("Overdue");
      const dueSoon = initial.group("Due soon");
      assert.ok(overdue !== undefined && dueSoon !== undefined, "Due draws both result groups");
      assert.deepEqual(overdue.rows, [], "Overdue is empty");
      assert.deepEqual(dueSoon.rows, [], "Due soon is empty");
      assert.deepEqual(
        initial.taskActions.map((action) => action.href),
        ["/new/task?client=client-1"],
        "Due offers exactly its one scoped Add task action",
      );

      // The single action opens the scoped chooser, whose choice opens the form.
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("link", { name: "Add task" }).click(),
      ]);
      assert.equal(new URL(page.url()).pathname, "/new/task", "the Add task action opens the chooser");
      assert.equal(new URL(page.url()).search, "?client=client-1", "the chooser keeps the client scope");
      const chooser = readChooser(await page.content());
      assert.ok(chooser.choice("Acme — Delivery") !== undefined, "the chooser offers Acme — Delivery");
      await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("link", { name: "Acme — Delivery" }).click(),
      ]);
      assert.equal(new URL(page.url()).pathname, "/engagements/engagement-1/tasks/new", "the task form is open");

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

      await fillTaskForm(page, { title: "Send plan", owner: "Sam", dueDate: "2026-12-28" });
      const project = page.locator('select[name="projectId"]');
      await project.selectOption("project-1");
      assert.equal(await project.inputValue(), "project-1", "the live select shows Alpha after choosing it");
      await project.selectOption("project-2");
      assert.equal(await project.inputValue(), "project-2", "the live select shows Beta after changing it");

      const [posted] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === "POST"),
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Create task" }).click(),
      ]);
      assert.equal(posted.status(), 303, "the save returns a 303");
      assert.equal(posted.headers()["location"], "/tasks/task-1", "the save redirects to the saved task");

      const tasks = tasksOf(app.store);
      assert.equal(tasks.length, 1, "exactly one task is saved");
      const task = tasks[0]!;
      assert.equal(task.clientId, "client-1", "the task belongs to client-1");
      assert.equal(task.engagementId, "engagement-1", "the task belongs to engagement-1");
      assert.equal(task.projectId, "project-2", "the task belongs to Beta");
      assert.equal(task.title, "Send plan");
      assert.equal(task.owner, "Sam");
      assert.equal(task.dueDate, "2026-12-28");

      const expectOneTask = (duePage: ReturnType<typeof readDue>, path: string): void => {
        assert.equal(duePage.calendar.heading, "Due soon", `${path}: the calendar is headed Due soon`);
        assert.equal(duePage.calendar.range, "25 Dec 2026 – 1 Jan 2027", `${path}: the calendar states the year-crossing window`);
        assert.deepEqual(duePage.calendar.rangeDays, ["2026-12-25", "2027-01-01"], `${path}: the calendar caption names both endpoints`);
        assert.equal(duePage.calendar.total, "1 task due", `${path}: the calendar counts one task`);
        assert.deepEqual(
          duePage.calendar.days.filter((tile) => tile.marker).map((tile) => tile.date),
          ["2026-12-28"],
          `${path}: the calendar marks exactly 28 December`,
        );
        assert.deepEqual(
          duePage.calendar.days.filter((tile) => tile.tasks > 0).map((tile) => [tile.date, tile.tasks]),
          [["2026-12-28", 1]],
          `${path}: the one marked date carries one task`,
        );
        const dueSoon = duePage.group("Due soon");
        assert.ok(dueSoon !== undefined, `${path}: Due draws its Due soon group`);
        assert.equal(dueSoon.title, "Due soon", `${path}: the group heading reads Due soon`);
        assert.equal(dueSoon.printedCount, "1", `${path}: the group counts one task`);
        assert.equal(dueSoon.range, "25 Dec 2026 – 1 Jan 2027", `${path}: the group states the window`);
        assert.deepEqual(dueSoon.days, ["2026-12-25", "2027-01-01"], `${path}: the group caption names both endpoints`);
        assert.deepEqual(dueSoon.rows.map((entry) => entry.id), ["task-1"], `${path}: Due soon lists Send plan once`);
        assert.deepEqual(
          dueSoon.rows.map((entry) => entry.title),
          ["Send plan"],
          `${path}: the row shows the saved title`,
        );
        const found = duePage.row("task-1");
        assert.ok(found !== undefined, `${path}: Due draws the saved Send plan task`);
        assert.equal(found.title, "Send plan", `${path}: the row shows the saved title`);
        const projectField = found.field("Project");
        assert.ok(projectField !== undefined, `${path}: the row prints its Project field`);
        assert.deepEqual(
          projectField.links,
          [{ label: "Beta", href: "/projects/project-2" }],
          `${path}: Project links Beta to its page`,
        );
        const deadline = duePage.page.within(found.element, "data-deadline")[0];
        assert.equal(visibleText(deadline), "In 3 days", `${path}: the row reads In 3 days`);
        assert.equal(found.date, "Mon 28 Dec 2026", `${path}: the row shows the saved date words`);
      };

      for (const path of ["/due", "/due?client=client-1"]) {
        const dueReply = await get(app.origin, path);
        assert.equal(dueReply.status, 200, `${path}: the Due page is served after saving`);
        const due = readDue(dueReply.body);
        if (path.includes("client=client-1")) {
          const client = due.filters.find((entry) => entry.name === "client");
          assert.ok(client !== undefined, "the scoped Due page draws its client filter");
          assert.equal(client.selected, "client-1", "the scoped Due page retains the selected client");
        }
        expectOneTask(due, path);
      }

      const homeReply = await get(app.origin, "/");
      assert.equal(homeReply.status, 200, "Home is served after saving");
      const home = readHome(homeReply.body);
      assert.equal(homeGroupOf(home, "Tasks due soon")?.heading, "Due soon", "Home shows the Due soon heading");
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), ["task-1"], "Home lists Send plan once under Due soon");
      assert.deepEqual(
        homeRowsOf(home, "Tasks due soon").map((entry) => homeText(entry, "title")),
        ["Send plan"],
        "Home shows the saved Send plan title once",
      );
      assert.equal(homeRange(home, "Tasks due soon").text, "25 Dec 2026 – 1 Jan 2027", "Home states the year-crossing window");
      assert.deepEqual(homeRange(home, "Tasks due soon").days, ["2026-12-25", "2027-01-01"], "the Home agenda caption names both endpoints");
      const tile = homeCard(home, "due");
      assert.ok(tile !== undefined, "Home draws its due soon tile");
      assert.equal(tile.label, "Due soon", "the tile reads Due soon");
      assert.equal(tile.count, 1, "the tile counts the one saved task");
      assert.equal(tile.hint, "0 due today \u00b7 25 Dec 2026 – 1 Jan 2027", "the tile prints its subtotal and window");
      assert.equal(tile.rangeText, "25 Dec 2026 – 1 Jan 2027", "the tile states the window");
      assert.deepEqual(tile.rangeDays, ["2026-12-25", "2027-01-01"], "the tile marks both endpoint days");
    } finally {
      await context.close();
      await browser.close();
    }
  });
});
