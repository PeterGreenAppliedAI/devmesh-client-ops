/**
 * Home's activity feed over the real HTTP routes and a real store: an event's
 * saved edit detail becomes the plain-text description a reader meets, for the
 * lead rows and for the closed earlier-events disclosure, while the target's
 * current identity, links, ancestry, icon and relative age stay resolved the
 * way they always were. D1 to D4 plus the field labels, project clearing,
 * transcript attachment and private-content exclusion.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { readHome, homeField, homeText, type HomeRow } from "./home-groups.ts";
import { readRecord } from "./record-page.ts";
import { readForm } from "./form-page.ts";
import { readKanban, cardOfId, submittedValues } from "./kanban-page.ts";
import { startHarness } from "./mcp-harness.ts";
import { browserStyles, computedContrast, type BrowserPage } from "./browser-styles.ts";

const browserFixture = browserStyles();

const NOW = "2027-01-02T09:00:00.000Z";
const now = (): Date => new Date(NOW);

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly location: string;
}

function send(
  origin: string,
  path: string,
  options: { method?: string; form?: Readonly<Record<string, string>> } = {},
): Promise<Reply> {
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: new URL(origin).host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = origin;
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: new URL(origin).hostname, port: Number(new URL(origin).port), method, path, headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            location: String(response.headers.location ?? ""),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Open one seeded workspace document on its own temporary directory and serve it. */
async function serve(document: Record<string, unknown>): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "activity-details-"));
  roots.push(dir);
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(document), "utf8");
  return serveDir(dir);
}

/** Serve an existing directory under the pinned request and store clocks. */
async function serveDir(dir: string): Promise<Running> {
  const store = await openStore(dir, { now });
  const routes = registerRoutes(store, { now });
  const server = await startServer({ store, port: 0, routes, now });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "activity-details-"));
  roots.push(dir);
  return dir;
}

function settings(): Record<string, unknown> {
  return { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" };
}

function clientRecord(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name, background: "", contacts: "", stakeholders: "", requirements: "", objectives: "", ...extra };
}

function engagementRecord(id: string, clientId: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, clientId, name, objectives: "", status: "planned", ...extra };
}

function projectRecord(id: string, engagementId: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, engagementId, name, objectives: "", status: "planned", ...extra };
}

function taskRecord(id: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    title,
    status: "open",
    priority: "normal",
    owner: "",
    context: "",
    ...extra,
  };
}

function itemRecord(id: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, clientId: "client-1", engagementId: "engagement-1", kind: "blocker", title, context: "", state: "open", ...extra };
}

function meetingRecord(id: string, title: string, date: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, clientId: "client-1", engagementId: "engagement-1", title, date, notes: "", ...extra };
}

/** A schema-7 workspace carrying exactly the records and journal it is given. */
function documentWith(parts: {
  clients?: Record<string, unknown>[];
  engagements?: Record<string, unknown>[];
  projects?: Record<string, unknown>[];
  tasks?: Record<string, unknown>[];
  items?: Record<string, unknown>[];
  meetings?: Record<string, unknown>[];
  activity?: Record<string, unknown>[];
}): Record<string, unknown> {
  const activity = parts.activity ?? [];
  const clients = parts.clients ?? [clientRecord("client-1", "Acme")];
  const engagements = parts.engagements ?? [engagementRecord("engagement-1", "client-1", "Eng")];
  const projects = parts.projects ?? [];
  const tasks = parts.tasks ?? [];
  const items = parts.items ?? [];
  const meetings = parts.meetings ?? [];
  const maxEvent = activity.reduce((highest, event) => Math.max(highest, Number(event.id)), 0);
  const count = (records: readonly Record<string, unknown>[]): number =>
    records.reduce((highest, record) => Math.max(highest, Number(String(record.id).replace(/^.*-(\d+)$/, "$1"))), 0);
  return {
    schemaVersion: 7,
    clients,
    engagements,
    projects,
    tasks,
    items,
    meetings,
    transcripts: [],
    settings: settings(),
    timeEntries: [],
    runningTimer: null,
    activity,
    nextActivityId: maxEvent + 1,
    nextIds: {
      clients: count(clients) + 1,
      engagements: count(engagements) + 1,
      projects: count(projects) + 1,
      tasks: count(tasks) + 1,
      items: count(items) + 1,
      meetings: count(meetings) + 1,
    },
  };
}

/** The rows of the feed in both portions, lead rows first. */
function feedRows(home: ReturnType<typeof readHome>): readonly HomeRow[] {
  return [...home.activityRows, ...home.earlierActivityRows];
}

/** One activity panel's raw outer markup, for escaping and private-content checks. */
function activityPanel(home: ReturnType<typeof readHome>): string {
  const panel = home.panels.find((one) => one.panel === "activity");
  assert.ok(panel !== undefined, "the activity panel is drawn");
  return panel!.outer;
}

/** Submit values to a form's own action as one POST. */
function post(origin: string, action: string, values: Readonly<Record<string, string>>): Promise<Reply> {
  return send(origin, action, { method: "POST", form: values });
}

/** One task's edit form: its action and stored submitted values. */
async function taskEditForm(origin: string, id: string) {
  const page = await send(origin, `/tasks/${id}/edit`);
  assert.equal(page.status, 200, `/tasks/${id}/edit opens`);
  const form = readForm(page.body);
  return { action: form.action, values: { ...form.values }, form };
}

/** The visible text of one activity row's metadata line, left of its separator. */
function actionOf(row: HomeRow): string {
  return homeText(row, "action");
}

// ---------------------------------------------------------------------------
// D1: a pre-change workspace, movements through /kanban and a restart
// ---------------------------------------------------------------------------

describe("activity details: D1 saved movements survive a restart", () => {
  it("D1: reads Edited, then Moved to Waiting, then Moved to Done, newest first after a restart", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      clients: [clientRecord("client-1", "Acme")],
      engagements: [
        engagementRecord("engagement-1", "client-1", "Eng"),
        engagementRecord("engagement-2", "client-1", "Other"),
      ],
      projects: [projectRecord("project-1", "engagement-1", "P")],
      tasks: [taskRecord("task-1", "Send draft", { projectId: "project-1" })],
      // One five-key legacy edit: no detail, so it keeps reading `Edited`.
      activity: [
        { id: 1, at: "2027-01-01T09:00:00.000Z", action: "edit", targetKind: "task", targetId: "task-1" },
      ],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    let app = await serveDir(dir);
    try {
      const before = readHome((await send(app.origin, "/")).body);
      const beforeRows = feedRows(before).filter((row) => homeField(row, "title").href === "/tasks/task-1");
      assert.deepEqual(
        beforeRows.map(actionOf),
        ["Edited"],
        "a legacy five-key edit still reads Edited",
      );

      // The board's own rendered move form, submitted Waiting.
      const board = readKanban((await send(app.origin, "/kanban")).body);
      const card = cardOfId(board, "task-1");
      assert.ok(card?.move !== undefined, "the task carries a rendered move form");
      const move = card!.move!;
      assert.equal(move.action, "/tasks/task-1/move", "the movement posts to the task's own move route");
      const waiting = { ...submittedValues(move), status: "waiting" };
      const moved = await post(app.origin, move.action, waiting);
      assert.equal(moved.status, 303, "the movement redirects");

      // An out-of-scope move is refused with 400 and records nothing.
      const outOfScope = { ...waiting, scopeKind: "engagement", scopeId: "engagement-2" };
      const refused = await post(app.origin, move.action, outOfScope);
      assert.equal(refused.status, 400, "a move from a scope the task is not in is refused");

      // Repeating Waiting is a no-op: no new event.
      const eventsAfterFirst = app.store.snapshot().activity!.length;
      const repeated = await post(app.origin, move.action, waiting);
      assert.equal(repeated.status, 303, "the repeated movement redirects");
      assert.equal(app.store.snapshot().activity!.length, eventsAfterFirst, "a repeated save records no event");

      // Then Done from the freshly rendered board.
      const doneCard = cardOfId(readKanban((await send(app.origin, "/kanban")).body), "task-1");
      assert.ok(doneCard?.move !== undefined, "the waiting card still carries its move form");
      const done = await post(app.origin, doneCard!.move!.action, { ...submittedValues(doneCard!.move!), status: "done" });
      assert.equal(done.status, 303, "the completion redirects");

      const afterHome = readHome((await send(app.origin, "/")).body);
      const afterRows = feedRows(afterHome).filter((row) => homeField(row, "title").href === "/tasks/task-1");
      assert.equal(afterRows.length, 3, "exactly three edit rows for /tasks/task-1");
      assert.deepEqual(
        afterRows.map(actionOf),
        ["Moved to Done", "Moved to Waiting", "Edited"],
        "newest first, each movement names its own saved destination",
      );
      for (const row of afterRows) {
        assert.match(homeField(row, "meta").datetime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
      const detail = readRecord((await send(app.origin, "/tasks/task-1")).body);
      assert.equal(detail.fact("Status").text, "Done", "the task detail shows Done");

      // Close and reopen the same directory without reseeding it.
      const stored = app.store.snapshot();
      await app.close();
      app = await serveDir(dir);
      const reopened = app.store.snapshot();
      assert.deepEqual(reopened.activity, stored.activity, "the journal survives the restart");
      const restartedHome = readHome((await send(app.origin, "/")).body);
      const restartedRows = feedRows(restartedHome).filter((row) => homeField(row, "title").href === "/tasks/task-1");
      assert.deepEqual(
        restartedRows.map(actionOf),
        ["Moved to Done", "Moved to Waiting", "Edited"],
        "the restarted feed distinguishes the earlier movement from the later one",
      );
      assert.equal(readRecord((await send(app.origin, "/tasks/task-1")).body).fact("Status").text, "Done");
    } finally {
      await app.close();
    }
  });

  it("refuses an out-of-scope movement at the store boundary and records nothing", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      engagements: [
        engagementRecord("engagement-1", "client-1", "Eng"),
        engagementRecord("engagement-2", "client-1", "Other"),
      ],
      tasks: [taskRecord("task-1", "Send draft")],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      await assert.rejects(
        app.store.moveTask("task-1", "in_progress", { kind: "engagement", id: "engagement-2" }),
        ValidationError,
      );
      assert.equal(app.store.snapshot().activity!.length, 0, "a refused movement records nothing");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D2: the edit form and the live MCP bridge state the same wording
// ---------------------------------------------------------------------------

describe("activity details: D2 form and MCP parity", () => {
  it("D2: names the changed due date, then title and priority for both the form and patch_task", async () => {
    const harness = await startHarness({ now, storeNow: now });
    try {
      const store = harness.store;
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
      const first = await store.createTask({ clientId: client.id, engagementId: engagement.id, title: "Draft", priority: "normal", status: "open" });
      const second = await store.createTask({ clientId: client.id, engagementId: engagement.id, title: "Draft", priority: "normal", status: "open" });
      assert.equal(first.title, "Draft", "the first task starts as Draft");
      const beforeCount = store.snapshot().activity!.length;

      // Changing task-1's due date alone through its edit form.
      const dueForm = await taskEditForm(harness.origin, first.id);
      assert.equal(dueForm.values["title"], "Draft", "the edit form starts from the stored title");
      const savedDue = await post(harness.origin, dueForm.action, { ...dueForm.values, dueDate: "2027-01-12" });
      assert.equal(savedDue.status, 303, "the due-date save redirects");
      assert.equal(store.snapshot().activity!.length, beforeCount + 1, "one new row for the due-date save");
      let home = readHome((await send(harness.origin, "/")).body);
      let rows = feedRows(home);
      assert.equal(rows.length, beforeCount + 1, "one new row per save");
      assert.equal(homeText(rows[0]!, "action"), "Changed due date", "the due-date save names its field");
      assert.equal(homeField(rows[0]!, "title").href, `/tasks/${first.id}`, "and links its task");
      assert.ok(!activityPanel(home).includes("2027-01-12"), "the due date value stays out of the panel");
      assert.equal(store.snapshot().tasks.find((task) => task.id === first.id)!.dueDate, "2027-01-12");

      // Changing title to Send draft and priority to high together through the form.
      const titleForm = await taskEditForm(harness.origin, first.id);
      const afterDue = store.snapshot().activity!.length;
      const savedTitle = await post(harness.origin, titleForm.action, { ...titleForm.values, title: "Send draft", priority: "high" });
      assert.equal(savedTitle.status, 303, "the combined save redirects");
      assert.equal(store.snapshot().activity!.length, afterDue + 1, "one event for the combined save");
      home = readHome((await send(harness.origin, "/")).body);
      rows = feedRows(home);
      assert.equal(actionOf(rows[0]!), "Changed title and priority", "the combined save names both fields in their saved order");
      assert.equal(homeField(rows[0]!, "title").href, `/tasks/${first.id}`, "the combined save links task-1");
      assert.equal(store.snapshot().tasks.find((task) => task.id === first.id)!.title, "Send draft");

      // The live MCP bridge patches task-2 with both fields in one call.
      const outcome = await harness.client.callTool({
        name: "patch_task",
        arguments: { taskId: second.id, priority: "high", title: "Send draft" },
      });
      assert.notEqual(outcome.isError, true, "patch_task succeeds");
      home = readHome((await send(harness.origin, "/")).body);
      rows = feedRows(home);
      assert.equal(actionOf(rows[0]!), "Changed title and priority", "the MCP patch names the same two fields in the same order");
      assert.equal(
        homeField(rows[0]!, "title").href,
        `/tasks/${second.id}`,
        "the MCP patch links task-2, a distinct task from the form's save",
      );
      const distinct = new Set([homeField(rows[0]!, "title").href, homeField(rows[1]!, "title").href]);
      assert.equal(distinct.size, 2, "the two saves keep their distinct task links");
      assert.equal(store.snapshot().tasks.find((task) => task.id === second.id)!.title, "Send draft");
      assert.equal(store.snapshot().tasks.find((task) => task.id === second.id)!.priority, "high");
      assert.equal(store.snapshot().activity!.length, beforeCount + 3, "exactly one event per save");

      // A multi-field engagement edit exercises the saved label order and the
      // rounding rule, which reads as `rounding rule`.
      const engagementId = engagement.id;
      await store.updateEngagement(engagementId, { name: "Renamed", objectives: "New objectives", roundingRule: "half_hour" });
      home = readHome((await send(harness.origin, "/")).body);
      rows = feedRows(home);
      assert.equal(
        actionOf(rows[0]!),
        "Changed name, objectives and rounding rule",
        "the engagement edit names its saved fields in family order",
      );
      assert.equal(homeField(rows[0]!, "title").href, `/engagements/${engagementId}`);
    } finally {
      await harness.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Task notes, transcripts, project clearing and private-content exclusion
// ---------------------------------------------------------------------------

const noteMarker = "Orchid-reminder-marker-71";
const contextMarker = "Indigo-context-marker-83";
const clientProfileMarker = "Juniper-profile-marker-59";
const transcriptMarker = "Willow-transcript-marker-97";

describe("activity details: task note, transcript, project clearing and private markers", () => {
  it("reads Added note for one linked note and keeps the note text out of the panel", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      tasks: [taskRecord("task-1", "Send draft")],
      // One seeded creation draws the panel before the note is added.
      activity: [
        { id: 1, at: "2027-01-01T09:00:00.000Z", action: "create", targetKind: "task", targetId: "task-1" },
      ],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      const before = readHome((await send(app.origin, "/")).body);
      assert.equal(before.activityRows.length, 1, "the seeded creation draws the activity panel");
      const beforeCount = feedRows(before).length;
      await app.store.addTaskNote("task-1", noteMarker);
      const home = readHome((await send(app.origin, "/")).body);
      assert.equal(feedRows(home).length, beforeCount + 1, "one new event for the note");
      const newest = home.activityRows[0]!;
      assert.equal(actionOf(newest), "Added note", "a task's standalone note reads Added note");
      assert.equal(homeField(newest, "title").href, "/tasks/task-1", "the note row links its task");
      assert.equal(
        home.activityRows.filter((row) => actionOf(row) === "Added note").length,
        1,
        "exactly one linked Added note action appears",
      );
      assert.ok(!activityPanel(home).includes(noteMarker), "the note marker is absent from the panel's raw markup");
      assert.ok(!activityPanel(home).includes("Orchid"), "no part of the note text reaches the panel");
      const again = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(
        again.activityRows.map((row) => [row.id, actionOf(row)]),
        home.activityRows.map((row) => [row.id, actionOf(row)]),
        "a subsequent read leaves the feed unchanged",
      );
    } finally {
      await app.close();
    }
  });

  it("reads Changed transcript, Changed project and the ordinary labels with no private value in the panel", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      clients: [clientRecord("client-1", "Acme <Ltd>")],
      engagements: [engagementRecord("engagement-1", "client-1", "Eng")],
      projects: [
        projectRecord("project-1", "engagement-1", "Phase"),
        projectRecord("project-2", "engagement-1", "Other"),
      ],
      tasks: [taskRecord("task-1", "Send draft", { projectId: "project-1" })],
      meetings: [meetingRecord("meeting-1", "Kickoff", "2027-01-05")],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      // A transcript attached to the meeting.
      await transcriptService(app.store).importTranscript(
        { kind: "paste" as const, text: transcriptMarker },
        { meetingId: "meeting-1" },
      );
      // Clearing the task's project.
      await app.store.updateTask("task-1", { clearProject: true });
      // An ordinary edit carrying a private context marker.
      await app.store.updateTask("task-1", { context: contextMarker });
      // A client profile edit carrying its own private marker.
      await app.store.updateClient("client-1", { background: clientProfileMarker });

      const home = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(
        home.activityRows.slice(0, 4).map(actionOf),
        ["Changed background", "Changed context", "Changed project", "Changed transcript"],
        "newest first, each save names the field it changed",
      );
      assert.equal(home.activityRows[0]!.links.some((one) => one.href === "/clients/client-1"), true);
      assert.equal(homeField(home.activityRows[2]!, "title").href, "/tasks/task-1", "the project clearing links its task");
      assert.equal(homeField(home.activityRows[3]!, "title").href, "/meetings/meeting-1", "the transcript links its meeting");
      const panel = activityPanel(home);
      for (const marker of [transcriptMarker, contextMarker, clientProfileMarker]) {
        assert.ok(!panel.includes(marker), `the private marker ${marker} stays out of the raw panel`);
      }
      assert.ok(!panel.includes("Willow"), "no transcript text reaches the panel");
      assert.ok(!panel.includes("Indigo"), "no context text reaches the panel");
      assert.ok(!panel.includes("Juniper"), "no client profile text reaches the panel");
      // The metacharacter-bearing stored name stays escaped once.
      assert.ok(panel.includes("Acme &lt;Ltd&gt;"), "the linked client name is escaped exactly once");
      assert.ok(!panel.includes("Acme <Ltd>"), "the raw metacharacters never appear unescaped");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D3: five saved workflow edits read in reverse save order
// ---------------------------------------------------------------------------

describe("activity details: D3 five saved workflow destinations", () => {
  it("D3: names every saved destination and field, and keeps the values out of the panel", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      clients: [clientRecord("client-1", "Acme", { hourlyRate: 85 })],
      engagements: [engagementRecord("engagement-1", "client-1", "Eng", { status: "active" })],
      projects: [projectRecord("project-1", "engagement-1", "Phase", { status: "planned" })],
      tasks: [],
      items: [itemRecord("item-1", "Signed contract")],
      meetings: [meetingRecord("meeting-1", "Kickoff", "2027-01-05")],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      await app.store.updateMeeting("meeting-1", { notes: "Orchid minutes" });
      await app.store.updateItem("item-1", { state: "closed" });
      await app.store.updateClient("client-1", { hourlyRate: 137.25 });
      await app.store.updateEngagement("engagement-1", { status: "on_hold" });
      await app.store.updateProject("project-1", { status: "active" });

      const home = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(
        home.activityRows.slice(0, 5).map(actionOf),
        ["Moved to Active", "Moved to On hold", "Changed hourly rate", "Changed state to Closed", "Changed notes"],
        "the five leading actions read in reverse save order",
      );
      assert.deepEqual(
        home.activityRows.slice(0, 5).map((row) => homeField(row, "title").href),
        ["/projects/project-1", "/engagements/engagement-1", "/clients/client-1", "/items/item-1", "/meetings/meeting-1"],
        "each row links its current target record",
      );
      const panel = activityPanel(home);
      assert.ok(!panel.includes("Orchid minutes"), "the saved note text stays out of the panel");
      assert.ok(!panel.includes("137.25"), "the new rate stays out of the panel");
      assert.ok(!panel.includes("85.00"), "the previous rate as a displayed amount stays out of the panel");
      assert.ok(!panel.includes("$85"), "no dollar amount for the previous rate reaches the panel");
      assert.ok(!panel.includes("$137"), "no dollar amount for the new rate reaches the panel");
      assert.equal(panel.split("Orchid minutes").length - 1, 0);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D4: one mixed edit, the five-row disclosure and the rendered geometry
// ---------------------------------------------------------------------------

const d4Action =
  "Moved to In progress. Changed title, priority, owner, due date, context and project";

/** The selector for one activity row by the journal id it carries. */
function rowSelector(id: number): string {
  return `[data-panel="activity"] [data-record-id="${id}"]`;
}

describe("activity details: D4 one mixed edit over both feed portions and four viewports", () => {
  it("D4: reads one combined action, moves into the closed disclosure after five newer events, and stays readable", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      projects: [projectRecord("project-1", "engagement-1", "Phase")],
      tasks: [taskRecord("task-1", "Draft")],
      activity: [
        { id: 1, at: "2027-01-01T09:00:00.000Z", action: "create", targetKind: "task", targetId: "task-1" },
      ],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      // Seven task fields saved in one edit: movement first, then the fields.
      await app.store.updateTask("task-1", {
        status: "in_progress",
        title: "Send <draft> & review",
        priority: "high",
        owner: "Dana",
        dueDate: "2027-01-12",
        context: contextMarker,
        projectId: "project-1",
      });
      const event = app.store.snapshot().activity!.at(-1)!;
      const instant = event.at;
      const home = readHome((await send(app.origin, "/")).body);
      const row = home.activityRows[0]!;
      assert.equal(homeText(row, "action"), d4Action, "the mixed edit reads movement first, then the field list");
      assert.equal(row.id, String(event.id), "the event keeps its stored journal id");
      assert.equal(homeField(row, "title").href, "/tasks/task-1", "the row links its task");
      assert.ok(!homeText(row, "action").includes(contextMarker), "no field value appears in the action");
      assert.ok(!activityPanel(home).includes(contextMarker), "the private context marker stays out of the panel");
      assert.ok(!activityPanel(home).includes("2027-01-12"), "the due date value stays out of the panel");
      assert.equal(homeField(row, "meta").datetime, instant, "the machine-readable instant is unchanged");
      assert.ok(
        activityPanel(home).includes("Send &lt;draft&gt; &amp; review"),
        "the current title is escaped once in the panel",
      );

      // Five newer visible events push the original into the closed disclosure.
      await app.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Newer 1" });
      await app.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Newer 2" });
      await app.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Newer 3" });
      await app.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Newer 4" });
      await app.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Newer 5" });
      const later = readHome((await send(app.origin, "/")).body);
      assert.equal(later.activityRows.length, 5, "five lead rows stay visible");
      assert.ok(
        !later.activityRows.some((one) => one.id === String(event.id)),
        "the mixed edit leaves the five lead rows",
      );
      const disclosed = later.earlierActivityRows.filter((one) => one.id === String(event.id));
      assert.equal(disclosed.length, 1, "the mixed edit appears exactly once inside the earlier-events disclosure");
      assert.equal(homeText(disclosed[0]!, "action"), d4Action, "the disclosed row keeps the same complete wording");
      assert.equal(homeField(disclosed[0]!, "title").href, "/tasks/task-1", "and the same working task link");
      assert.equal(homeField(disclosed[0]!, "meta").datetime, instant, "and the same stored instant");

      // Geometry and contrast at both widths and both themes.
      for (const width of [390, 1366] as const) {
        for (const theme of ["light", "dark"] as const) {
          const where = `${width}px ${theme}`;
          await browserFixture.withPage({ origin: app.origin, path: "/" }, { width, theme }, async (page: BrowserPage) => {
            const measure = async (selector: string) =>
              await page.locator(selector).first().evaluate((element) => {
                interface B { left: number; top: number; right: number; bottom: number; width: number; height: number; }
                const boxOf = (rect: DOMRect): B => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
                const fragments: B[] = [];
                const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                  if ((node.textContent ?? "").trim() === "") continue;
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  for (const rect of Array.from(range.getClientRects())) {
                    if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
                  }
                }
                let background = "rgba(0, 0, 0, 0)";
                for (let node: Element | null = element; node !== null; node = node.parentElement) {
                  const fill = getComputedStyle(node).backgroundColor;
                  if (fill !== "rgba(0, 0, 0, 0)" && fill !== "transparent") {
                    background = fill;
                    break;
                  }
                }
                return {
                  fragments,
                  box: boxOf(element.getBoundingClientRect()),
                  foreground: getComputedStyle(element).color,
                  background,
                  scrollWidth: document.documentElement.scrollWidth,
                  clientWidth: document.documentElement.clientWidth,
                };
              });
            const de = await measure('[data-panel="activity"] [data-list="initial"]');
            assert.ok(de.scrollWidth <= width + 0.5, `${where}: the document fits the viewport horizontally`);

            // Open the earlier-events disclosure through its own control.
            const disclosure = page.locator('[data-panel="activity"] details');
            assert.equal(await disclosure.count(), 1, `${where}: the disclosure is drawn`);
            await disclosure.locator("summary").click();
            const earlier = page.locator(`${rowSelector(event.id)}`);
            assert.equal(await earlier.count(), 1, `${where}: opening the disclosure reveals the earlier event exactly once`);
            const link = earlier.locator('a[href="/tasks/task-1"]');
            assert.ok((await link.count()) >= 1, `${where}: the disclosed task link is revealed`);

            const rowText = await earlier.first().innerText();
            assert.ok(
              rowText.replace(/\s+/g, " ").includes(d4Action),
              `${where}: the complete disclosed action reads in full`,
            );
            const ageText = await earlier.first().locator("time").first().innerText();
            assert.ok(
              ageText.replace(/\s+/g, " ").trim().length > 0,
              `${where}: the disclosed row keeps its relative age`,
            );
            assert.match(
              await earlier.first().locator("time").first().getAttribute("datetime") ?? "",
              /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
              `${where}: the disclosed row keeps its machine-readable instant`,
            );

            const meta = await measure(`${rowSelector(event.id)} [data-field="action"]`);
            assert.ok(meta.fragments.length > 0, `${where}: the action prints text fragments`);
            for (const fragment of meta.fragments) {
              assert.ok(
                fragment.left >= meta.box.left - 0.5 && fragment.right <= meta.box.right + 0.5,
                `${where}: every action fragment stays within its own element`,
              );
              assert.ok(fragment.right <= width + 0.5 && fragment.left >= -0.5, `${where}: every fragment stays inside the viewport`);
            }
            const contrast = computedContrast(meta.foreground, meta.background);
            assert.ok(contrast >= 4.5, `${where}: the action text reaches 4.5:1 (${contrast.toFixed(2)}:1)`);

            // The title and the action row occupy separate vertical bands, and
            // the neighbouring row stays distinct from this one.
            const titleBox = await measure(`${rowSelector(event.id)} [data-field="title"]`);
            assert.ok(
              titleBox.box.bottom <= meta.fragments[0]!.top + 0.5 || titleBox.fragments.every((fragment) => fragment.bottom <= meta.fragments[0]!.top + 0.5),
              `${where}: the title sits above the action's text`,
            );
            // The neighbouring row carries its own vertical band, clear of this one.
            const sibling = await page
              .locator(`[data-panel="activity"] details li:not([data-record-id="${event.id}"])`)
              .first()
              .evaluate((element) => {
                const rect = element.getBoundingClientRect();
                return { top: rect.top, bottom: rect.bottom };
              });
            assert.ok(
              sibling.bottom <= titleBox.box.top + 0.5 || sibling.top >= meta.box.bottom - 0.5 || sibling.top > meta.fragments[0]!.bottom,
              `${where}: the neighbouring row stays distinct from this one`,
            );
          });
        }
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Every saved workflow destination, including reopening an item
// ---------------------------------------------------------------------------

describe("activity details: every saved workflow destination reads its own enum wording", () => {
  it("reads each task status, engagement status and item state as enumLabel words", async () => {
    const dir = tempDir();
    const seeded = documentWith({
      clients: [clientRecord("client-1", "Acme")],
      engagements: [engagementRecord("engagement-1", "client-1", "Eng", { status: "planned" })],
      projects: [projectRecord("project-1", "engagement-1", "Phase", { status: "planned" })],
      tasks: [taskRecord("task-1", "Send draft")],
      items: [itemRecord("item-1", "Signed contract")],
      activity: [
        { id: 1, at: "2027-01-01T09:00:00.000Z", action: "create", targetKind: "task", targetId: "task-1" },
      ],
    });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seeded), "utf8");
    const app = await serveDir(dir);
    try {
      const read = async (): Promise<readonly string[]> =>
        readHome((await send(app.origin, "/")).body).activityRows.map(actionOf);

      await app.store.updateTask("task-1", { status: "in_progress" });
      assert.equal((await read())[0], "Moved to In progress", "a task moves to In progress");
      await app.store.updateTask("task-1", { status: "waiting" });
      assert.equal((await read())[0], "Moved to Waiting", "a task moves to Waiting");
      await app.store.updateTask("task-1", { status: "open" });
      assert.equal((await read())[0], "Moved to Open", "a task reopens to Open");
      await app.store.updateEngagement("engagement-1", { status: "active" });
      assert.equal((await read())[0], "Moved to Active", "an engagement moves to Active");
      await app.store.updateEngagement("engagement-1", { status: "on_hold" });
      assert.equal((await read())[0], "Moved to On hold", "an engagement moves to On hold");
      await app.store.updateEngagement("engagement-1", { status: "completed" });
      assert.equal((await read())[0], "Moved to Completed", "an engagement moves to Completed");
      await app.store.updateProject("project-1", { status: "active" });
      assert.equal((await read())[0], "Moved to Active", "a project moves to Active");

      // A work item closes, then reopens: both state wordings are shown.
      await app.store.updateItem("item-1", { state: "closed" });
      assert.equal((await read())[0], "Changed state to Closed", "closing an item names its state");
      await app.store.updateItem("item-1", { state: "open" });
      assert.equal((await read())[0], "Changed state to Open", "reopening an item names its state");

      // A mixed work-item edit: state first, then its ordinary field list.
      await app.store.updateItem("item-1", { state: "closed", title: "Signed <contract>", context: contextMarker });
      const combined = await read();
      assert.equal(
        combined[0],
        "Changed state to Closed. Changed title and context",
        "the mixed item edit names the movement first, then its saved field labels",
      );
      const home = readHome((await send(app.origin, "/")).body);
      assert.ok(!activityPanel(home).includes(contextMarker), "the context marker stays out of the panel");
      assert.ok(activityPanel(home).includes("Signed &lt;contract&gt;"), "the current title is escaped once");
    } finally {
      await app.close();
    }
  });
});
