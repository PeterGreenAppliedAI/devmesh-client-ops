/**
 * Home as one composed page: the compact summary carrying the request-local
 * day and the Due counts, each qualifying task shown once in the first
 * attention group it belongs to, the recent-activity feed followed by the
 * unfinished engagements in one secondary panel, and the whole page's creation
 * starts in one compact action area.
 *
 * Every assertion is made against the rendered document at one fixed local day,
 * so a date, a heading, a row order and a link are read the way the operator
 * reads them. The last block reads the one stylesheet Home carries, because the
 * panel layout is authored there and nowhere else.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseForm, unescapeHtml } from "./fixtures/transcript-http.ts";
import { createStartHref } from "../src/create-start-pages.ts";
import { renderDashboard, selectDashboard } from "../src/dashboard.ts";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "home-composition-"));
  roots.push(dir);
  return dir;
}

/** A local noon clock, so no time zone can move the reference day. */
function clockAt(date: string): Date {
  return new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 12, 0, 0);
}

/** The fixed reference day every composed-page case reads. */
const TODAY = "2026-12-04";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(origin: string, options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {}): Promise<Reply> {
  const url = new URL(origin);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = origin;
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

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/**
 * Install one fixed system clock by replacing the global `Date` with a subclass
 * that answers the injected instant for every no-argument construction and for
 * `Date.now()`, so the page reads the fixed local day.
 */
function withSystemClock(read: () => Date): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(read().getTime());
      else super(...(args as [number]));
    }

    static override now(): number {
      return read().getTime();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = Real;
  };
}

/** Start the real registered routes over an on-disk store at the fixed day. */
async function running(): Promise<Running> {
  const restore = withSystemClock(() => clockAt(TODAY));
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
      restore();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading the rendered document
// ---------------------------------------------------------------------------

/** Home's main content, so no shell region can satisfy an expectation. */
function mainOf(document: string): string {
  const start = document.indexOf('<main id="main"');
  assert.ok(start >= 0, "Home carries its one main landmark");
  const end = document.indexOf("</main>", start);
  return document.slice(start, end < 0 ? undefined : end);
}

/** The attention area: Home's main content before the secondary panel. */
function attentionOf(document: string): string {
  const main = mainOf(document);
  const at = main.indexOf('<div class="home-panel home-secondary">');
  return at < 0 ? main : main.slice(0, at);
}

/** One group: its heading to the close of its section. */
function groupOf(document: string, title: string): string {
  const at = document.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  assert.ok(at >= 0, `Home draws ${title}`);
  const end = document.indexOf("</section>", at);
  return document.slice(at, end < 0 ? undefined : end);
}

function hasGroup(document: string, title: string): boolean {
  return document.includes(`<h2>${escapeHtml(title)}</h2>`);
}

/** The `<li class="row">` bodies of one scope, in document order. */
function rowsOf(scope: string): string[] {
  return [...scope.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

/** The record ids a scope links, in order, for one family. */
function linkedIds(scope: string, family: string): string[] {
  return [...scope.matchAll(new RegExp(`href="/${family}/([^"/]+)"`, "g"))].map((match) => unescapeHtml(match[1]));
}

/** Home's one compact creation area inside `main`. */
function actionsOf(document: string): string {
  const main = mainOf(document);
  const at = main.indexOf('<div class="home-actions">');
  assert.ok(at >= 0, "Home carries its one compact creation area");
  const end = main.indexOf("</div>", at);
  return main.slice(at, end < 0 ? undefined : end);
}

// ---------------------------------------------------------------------------
// The empty workspace
// ---------------------------------------------------------------------------

describe("home: an empty workspace states one sentence and offers one action area", () => {
  it("renders the Home h1, the local day, zero counts and exactly one sentence", async () => {
    const app = await running();
    try {
      const home = await send(app.origin, { path: "/" });
      assert.equal(home.status, 200);
      const main = mainOf(home.body);
      assert.ok(main.includes("<h1>Home</h1>"), "the shell supplies the Home h1");
      assert.ok(
        main.includes('<p class="due-summary"><time datetime="2026-12-04">'),
        "the summary carries the local reference day as a semantic time",
      );
      assert.ok(main.includes('href="/due" class="ui-link">0 overdue \u00b7 0 due this week</a>'));
      assert.equal(main.split("Nothing needs attention.").length - 1, 1, "the sentence appears once");
      // No empty heading, no activity or engagement panel, no per-group action
      // and no Browse clients row survives anywhere in the main content.
      assert.equal(main.split("<h2>").length - 1, 0, "no group heading is drawn");
      assert.ok(!main.includes("home-panel"), "no panel is drawn without content");
      assert.ok(!home.body.includes("Browse clients"));
      assert.ok(!home.body.includes("Nothing needs attention here."));
      assert.ok(!home.body.includes("No recorded activity yet."));
      assert.ok(!home.body.includes("No unfinished engagements"));
      // One creation link each, with the two work starts together.
      const area = actionsOf(home.body);
      for (const href of ["/new/task", "/new/work-item", "/clients/new"]) {
        assert.equal(main.split(`href="${href}"`).length - 1, 1, `${href} is offered once`);
      }
      const taskAt = area.indexOf('href="/new/task"');
      const itemAt = area.indexOf('href="/new/work-item"');
      assert.ok(taskAt >= 0 && itemAt > taskAt, "Add task precedes Add work item");
      assert.equal(area.slice(taskAt, itemAt).split("href=").length - 1, 1, "no start between them");
      assert.ok(area.includes(escapeHtml("Add a client before adding an engagement.")));
      assert.ok(!area.includes("Add engagement</summary>"), "no disclosure without an active client");
      // The global New menu still offers all four global starts.
      const menu = home.body.slice(home.body.indexOf('<details class="new-menu">'), home.body.indexOf("</details>", home.body.indexOf('<details class="new-menu">')));
      for (const [name, href] of [
        ["Client", "/clients/new"],
        ["Task", "/new/task"],
        ["Work item", "/new/work-item"],
        ["Meeting", "/new/meeting"],
      ] as const) {
        assert.match(menu, new RegExp(`href="${href}"[^>]*>${name}</a>`), `the New menu offers ${name}`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The fixed Dec 4, 2026 fixture
// ---------------------------------------------------------------------------

interface Fixture {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly renewId: string;
  readonly replyId: string;
  readonly accessId: string;
}

/**
 * The fixed local Dec 4, 2026 fixture: Renew is an open high-priority task due
 * yesterday (overdue), Reply is a waiting task due inside the window, and Access
 * is an open blocker with no date.
 */
async function seedFixture(store: Store): Promise<Fixture> {
  const client = await store.createClient({ name: "Northwind & Sons" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer <2026>" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Rollout" });
  const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
  const renew = await store.createTask({
    ...base, title: "Renew", status: "open", priority: "high", owner: "Ada", dueDate: "2026-12-03",
  });
  const reply = await store.createTask({
    ...base, title: "Reply", status: "waiting", priority: "normal", owner: "Bo", dueDate: "2026-12-09",
  });
  const access = await store.createItem({
    ...base, kind: "blocker", title: "Access", state: "open",
  });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    renewId: renew.id,
    replyId: reply.id,
    accessId: access.id,
  };
}

describe("home: one row per qualifying record in its first attention group", () => {
  it("shows Renew, Reply and Access exactly once each under their own group", async () => {
    const app = await running();
    try {
      const ids = await seedFixture(app.store);
      const home = await send(app.origin, { path: "/" });
      const attention = attentionOf(home.body);
      assert.ok(
        attention.includes('href="/due" class="ui-link">1 overdue \u00b7 1 due this week</a>'),
        "the counts come from the whole selection",
      );
      // Each record id is matched exactly once in the attention area.
      assert.equal(attention.split(`href="/tasks/${ids.renewId}"`).length - 1, 1, "Renew once");
      assert.equal(attention.split(`href="/tasks/${ids.replyId}"`).length - 1, 1, "Reply once");
      assert.equal(attention.split(`href="/items/${ids.accessId}"`).length - 1, 1, "Access once");

      // Each sits under its own group.
      assert.deepEqual(linkedIds(groupOf(attention, "Overdue tasks"), "tasks"), [ids.renewId]);
      assert.deepEqual(linkedIds(groupOf(attention, "Tasks due soon"), "tasks"), [ids.replyId]);
      assert.deepEqual(linkedIds(groupOf(attention, "Open blockers"), "items"), [ids.accessId]);

      // Renew shows its plain priority and its overdue badge.
      const renew = rowsOf(groupOf(attention, "Overdue tasks"))[0];
      assert.ok(renew.includes("High"), "Renew reads its priority");
      assert.match(renew, /<span class="badge badge-danger" data-tone="danger">Overdue<\/span>/);
      // Reply shows its waiting state and its due-soon badge.
      const reply = rowsOf(groupOf(attention, "Tasks due soon"))[0];
      assert.match(reply, /<span class="badge badge-warning" data-tone="warning">Waiting<\/span>/);
      assert.match(reply, /<span class="badge badge-warning" data-tone="warning">Due soon<\/span>/);
      // Access shows its plain kind and its open state badge.
      const access = rowsOf(groupOf(attention, "Open blockers"))[0];
      assert.ok(access.includes("Blocker"), "the kind is plain text");
      assert.match(access, /<span class="badge badge-info" data-tone="info">Open<\/span>/);

      // The rows keep their ancestry and the tasks their owner, priority, state
      // and due date.
      assert.ok(renew.includes(`project <a href="/projects/${ids.projectId}">Rollout</a>`));
      assert.ok(renew.includes(`client <a href="/clients/${ids.clientId}">Northwind &amp; Sons</a>`));
      assert.ok(renew.includes(`engagement <a href="/engagements/${ids.engagementId}">Retainer &lt;2026&gt;</a>`));
      assert.ok(renew.includes("Ada"), "the stored owner is shown");
      assert.ok(renew.includes('<time datetime="2026-12-03">Thu 3 Dec 2026</time>'));
      assert.match(renew, /<span class="badge badge-info" data-tone="info">Open<\/span>/);
      assert.ok(reply.includes("Bo"));
      assert.ok(reply.includes('<time datetime="2026-12-09">Wed 9 Dec 2026</time>'));

      // The duplicate groups are absent because their records already lead.
      assert.ok(!hasGroup(attention, "High-priority tasks"), "no duplicate high-priority group");
      assert.ok(!hasGroup(attention, "Waiting tasks"), "no duplicate waiting group");
    } finally {
      await app.close();
    }
  });

  it("keeps the range endpoints as two semantic dates each", async () => {
    const app = await running();
    try {
      await seedFixture(app.store);
      const home = await send(app.origin, { path: "/" });
      const overdue = groupOf(attentionOf(home.body), "Overdue tasks");
      const overdueRange = /<p class="range">([\s\S]*?)<\/p>/.exec(overdue);
      assert.notEqual(overdueRange, null);
      assert.deepEqual(
        [...overdueRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-03", "2026-12-03"],
      );
      assert.ok(
        overdueRange![1].includes('<time datetime="2026-12-03">Thu 3 Dec 2026</time> to <time datetime="2026-12-03">Thu 3 Dec 2026</time>'),
      );
      const soon = groupOf(attentionOf(home.body), "Tasks due soon");
      const soonRange = /<p class="range">([\s\S]*?)<\/p>/.exec(soon);
      assert.notEqual(soonRange, null);
      assert.deepEqual(
        [...soonRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-04", "2026-12-11"],
      );
      assert.ok(
        soonRange![1].includes('<time datetime="2026-12-04">Fri 4 Dec 2026</time> to <time datetime="2026-12-11">Fri 11 Dec 2026</time>'),
      );
    } finally {
      await app.close();
    }
  });

  it("gives an undated high-priority Renew its own row under High-priority tasks", async () => {
    const app = await running();
    try {
      const ids = await seedFixture(app.store);
      const undated = await app.store.createTask({
        clientId: ids.clientId, engagementId: ids.engagementId, title: "Renew", status: "open", priority: "high",
      });
      assert.notEqual(undated.id, ids.renewId, "the two Renew records are distinct");
      const home = await send(app.origin, { path: "/" });
      const attention = attentionOf(home.body);
      assert.deepEqual(linkedIds(groupOf(attention, "Overdue tasks"), "tasks"), [ids.renewId]);
      assert.ok(hasGroup(attention, "High-priority tasks"), "the undated task earns the group");
      const high = groupOf(attention, "High-priority tasks");
      assert.deepEqual(linkedIds(high, "tasks"), [undated.id]);
      const row = rowsOf(high)[0];
      assert.ok(row.includes("No due date"), "an undated task says so");
      assert.doesNotMatch(row, /<time\b/, "an undated task carries no time element");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The one Add engagement disclosure
// ---------------------------------------------------------------------------

describe("home: one closed Add engagement disclosure from the active clients", () => {
  it("offers exactly the scoped new-engagement links for the active clients, in stored order", async () => {
    const app = await running();
    try {
      const alpha = await app.store.createClient({ name: "Alpha & Co" });
      const beta = await app.store.createClient({ name: "Beta <Ltd>" });
      const gamma = await app.store.createClient({ name: "Gamma" });
      await app.store.setArchived("client", gamma.id, true);
      const home = await send(app.origin, { path: "/" });
      const area = actionsOf(home.body);
      const disclosure = /<details class="add-engagement">([\s\S]*?)<\/details>/.exec(area);
      assert.notEqual(disclosure, null, "the engagement starts sit behind one disclosure");
      assert.ok(!area.includes('<details class="add-engagement" open'), "the disclosure starts closed");
      assert.ok(disclosure![1].includes("<summary>Add engagement</summary>"));
      assert.deepEqual(
        [...disclosure![1].matchAll(/href="([^"]+)"/g)].map((match) => unescapeHtml(match[1])),
        [
          createStartHref("task", { kind: "client", id: alpha.id }).replace("/new/task?client=", "/clients/").length === 0
            ? ""
            : `/clients/${encodeURIComponent(alpha.id)}/engagements/new`,
          `/clients/${encodeURIComponent(beta.id)}/engagements/new`,
        ].filter((href) => href !== ""),
        "one scoped GET link per active client, in stored order",
      );
      assert.ok(!area.includes(`/clients/${encodeURIComponent(gamma.id)}/engagements/new`), "an archived client is absent");
      assert.ok(disclosure![1].includes("Add engagement for Alpha &amp; Co"), "the label is escaped text");
      assert.ok(disclosure![1].includes("Add engagement for Beta &lt;Ltd&gt;"));
      assert.ok(!disclosure![1].includes("<Ltd>"), "the label never becomes markup");
      // The links are GETs, never a write endpoint.
      assert.ok(!home.body.includes('href="/engagements/new"'));
    } finally {
      await app.close();
    }
  });

  it("offers the same links when no engagement is unfinished", async () => {
    const app = await running();
    try {
      const alpha = await app.store.createClient({ name: "Alpha" });
      const beta = await app.store.createClient({ name: "Beta" });
      await app.store.createEngagement({ clientId: alpha.id, name: "Done one", status: "completed" });
      const home = await send(app.origin, { path: "/" });
      const area = actionsOf(home.body);
      const disclosure = /<details class="add-engagement">([\s\S]*?)<\/details>/.exec(area);
      assert.notEqual(disclosure, null);
      assert.deepEqual(
        [...disclosure![1].matchAll(/href="([^"]+)"/g)].map((match) => unescapeHtml(match[1])),
        [
          `/clients/${encodeURIComponent(alpha.id)}/engagements/new`,
          `/clients/${encodeURIComponent(beta.id)}/engagements/new`,
        ],
      );
      // No unfinished engagement exists, so the overview panel is omitted while
      // the attention sentence stands alone before it.
      assert.ok(!hasGroup(home.body, "Engagements in progress"));
      assert.equal(mainOf(home.body).split("Nothing needs attention.").length - 1, 1);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The secondary panel
// ---------------------------------------------------------------------------

describe("home: activity and unfinished engagements in one secondary panel", () => {
  it("puts the overview's engagement rows in selector order, each with its status and client", async () => {
    const app = await running();
    try {
      const alpha = await app.store.createClient({ name: "Alpha" });
      const beta = await app.store.createClient({ name: "Beta" });
      const planned = await app.store.createEngagement({ clientId: beta.id, name: "Planned work" });
      const active = await app.store.createEngagement({ clientId: alpha.id, name: "Active work", status: "active" });
      const onHold = await app.store.createEngagement({ clientId: alpha.id, name: "Paused work", status: "on_hold" });
      await app.store.createEngagement({ clientId: alpha.id, name: "Finished", status: "completed" });
      const home = await send(app.origin, { path: "/" });
      const overview = groupOf(home.body, "Engagements in progress");
      const selected = selectDashboard(app.store.snapshot(), TODAY).sections.find(
        (section) => section.kind === "engagement",
      )!.rows;
      assert.deepEqual(linkedIds(overview, "engagements"), selected.map((row) => row.id));
      const rows = rowsOf(overview);
      assert.equal(rows.length, selected.length, "one row per selected engagement");
      const statusOf: Readonly<Record<string, string>> = {
        [planned.id]: "Planned",
        [active.id]: "Active",
        [onHold.id]: "On hold",
      };
      for (const [index, row] of rows.entries()) {
        const id = selected[index].id;
        assert.ok(row.includes(`href="/engagements/${id}"`), `row ${index} links its engagement`);
        assert.ok(row.includes(`>${statusOf[id]}</span>`), `row ${index} reads its status`);
        assert.match(row, /client <a href="\/clients\/[^"]+"/, `row ${index} links its client`);
      }
      for (const id of [onHold.id, active.id, planned.id]) {
        assert.ok(linkedIds(overview, "engagements").includes(id), "each unfinished engagement appears");
      }
      // A corresponding activity event still appears independently: the
      // engagement's create is in the feed, beside the overview.
      const activity = groupOf(home.body, "Recent activity");
      assert.ok(activity.includes(`href="/engagements/${onHold.id}"`));
      // Activity precedes the engagement overview in the same panel.
      const secondary = mainOf(home.body).slice(mainOf(home.body).indexOf('<div class="home-panel home-secondary">'));
      assert.ok(secondary.indexOf("<h2>Recent activity</h2>") < secondary.indexOf("<h2>Engagements in progress</h2>"));
    } finally {
      await app.close();
    }
  });

  it("states the sentence once before an activity-only or engagements-only panel", async () => {
    const app = await running();
    try {
      // An activity-only workspace: a create event names a record but the
      // engagement overview has nothing to show, because the only engagement
      // is complete.
      const anchorClient = await app.store.createClient({ name: "Anchor" });
      const done = await app.store.createEngagement({ clientId: anchorClient.id, name: "Finished", status: "completed" });
      const task = await app.store.createTask({
        clientId: anchorClient.id, engagementId: done.id, title: "Unparented", status: "done",
      });
      const snapshot = app.store.snapshot();
      const activityOnly: Snapshot = { ...snapshot, projects: [], tasks: [task], items: [] };
      const activityHome = renderDashboard(activityOnly, clockAt(TODAY)).html;
      assert.equal(mainOf(activityHome).split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(hasGroup(activityHome, "Recent activity"), "the populated feed is drawn");
      assert.ok(!hasGroup(activityHome, "Engagements in progress"), "the empty overview is omitted");
      const sentenceAt = mainOf(activityHome).indexOf("Nothing needs attention.");
      assert.ok(sentenceAt >= 0 && sentenceAt < mainOf(activityHome).indexOf("<h2>Recent activity</h2>"), "the sentence precedes the panel");
      assert.ok(!mainOf(activityHome).includes("home-panel home-work"), "no empty work panel");

      // An engagements-only workspace: the feed is empty, so only the overview
      // is drawn, again after the one sentence.
      const client = await app.store.createClient({ name: "Solo" });
      await app.store.createEngagement({ clientId: client.id, name: "Open work" });
      const engagementsOnly: Snapshot = { ...app.store.snapshot(), activity: [] };
      const engagementHome = renderDashboard(engagementsOnly, clockAt(TODAY)).html;
      assert.equal(mainOf(engagementHome).split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(!hasGroup(engagementHome, "Recent activity"), "the empty feed is omitted");
      assert.ok(hasGroup(engagementHome, "Engagements in progress"), "the populated overview is drawn");
      assert.ok(
        mainOf(engagementHome).indexOf("Nothing needs attention.") < mainOf(engagementHome).indexOf("<h2>Engagements in progress</h2>"),
        "the sentence precedes the overview",
      );
      // A sole populated panel is marked single, so the layout gives it the lot.
      assert.ok(mainOf(engagementHome).includes('<div class="home-grid home-single">'));
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Following a creation link and archiving an ancestor
// ---------------------------------------------------------------------------

describe("home: a creation link leads to a real record that then earns attention", () => {
  it("follows the Add task chooser, submits qualifying work and drops it once an ancestor is archived", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      // The rendered Home link names the chooser.
      const home = await send(app.origin, { path: "/" });
      const addTask = /<a href="([^"]+)" class="action-secondary ui-link">Add task<\/a>/.exec(actionsOf(home.body));
      assert.notEqual(addTask, null);
      assert.equal(unescapeHtml(addTask![1]), createStartHref("task"));
      const chooser = await send(app.origin, { path: unescapeHtml(addTask![1]) });
      assert.equal(chooser.status, 200);
      const chosen = `/engagements/${encodeURIComponent(engagement.id)}/tasks/new`;
      assert.ok(chooser.body.includes(`href="${escapeHtml(chosen)}"`), "the chooser names the scoped creation form");
      // The form's own controls are submitted with a qualifying due date.
      const form = parseForm(await (await send(app.origin, { path: chosen })).body);
      assert.equal(form.method, "post");
      const values = Object.fromEntries([...form.controls].filter(([, control]) => control.enabled).map(([name, control]) => [name, control.value]));
      const created = await send(app.origin, {
        method: "POST",
        path: form.action,
        form: { ...values, title: "Filed return", status: "open", priority: "high", dueDate: "2026-12-03" },
      });
      assert.equal(created.status, 303, "the create redirects to the new record");
      const taskId = decodeURIComponent(String(created.headers.location)).split("/").pop()!;
      // The next GET / shows its attention row.
      const after = await send(app.origin, { path: "/" });
      assert.equal(attentionOf(after.body).split(`href="/tasks/${escapeHtml(taskId)}"`).length - 1, 1, "the new task is shown once");
      assert.ok(groupOf(attentionOf(after.body), "Overdue tasks").includes(`href="/tasks/${escapeHtml(taskId)}"`));
      // Archiving its ancestor removes the descendant on the next GET /.
      await app.store.setArchived("engagement", engagement.id, true);
      const archived = await send(app.origin, { path: "/" });
      assert.ok(!attentionOf(archived.body).includes(`href="/tasks/${escapeHtml(taskId)}"`), "the descendant disappears");
      assert.equal(mainOf(archived.body).split("Nothing needs attention.").length - 1, 1, "one sentence remains");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The 25-record fixture and the activity disclosure
// ---------------------------------------------------------------------------

describe("home: every qualifying record keeps the selector's order", () => {
  it("shows all 25 tasks and all 25 blockers in selector order inside their groups", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      for (let index = 0; index < 25; index += 1) {
        await app.store.createTask({ ...base, title: `Task ${index}`, dueDate: "2026-12-03" });
      }
      for (let index = 0; index < 25; index += 1) {
        await app.store.createItem({ ...base, kind: "blocker", title: `Blocker ${index}`, state: "open" });
      }
      const home = await send(app.origin, { path: "/" });
      const attention = attentionOf(home.body);
      const selected = selectDashboard(app.store.snapshot(), TODAY).sections;
      const expectedTasks = selected.find((section) => section.kind === "overdue")!.rows.map((row) => row.id);
      const expectedBlockers = selected.find((section) => section.kind === "blocker")!.rows.map((row) => row.id);
      assert.equal(expectedTasks.length, 25);
      assert.equal(expectedBlockers.length, 25);
      assert.deepEqual(linkedIds(groupOf(attention, "Overdue tasks"), "tasks"), expectedTasks);
      assert.deepEqual(linkedIds(groupOf(attention, "Open blockers"), "items"), expectedBlockers);
    } finally {
      await app.close();
    }
  });
});

describe("home: the earlier-events disclosure", () => {
  it("shows the newest five and the next fifteen behind one closed disclosure, hiding the oldest", async () => {
    const app = await running();
    try {
      const anchorClient = await app.store.createClient({ name: "Anchor" });
      const anchorEngagement = await app.store.createEngagement({ clientId: anchorClient.id, name: "Feed" });
      const task = await app.store.createTask({
        clientId: anchorClient.id, engagementId: anchorEngagement.id, title: "Anchor", status: "open", dueDate: "2026-12-03",
      });
      const snapshot = app.store.snapshot();
      const events = Array.from({ length: 21 }, (_, index) => ({
        id: index + 1,
        // Newest first: index 0 is the newest instant.
        at: new Date(Date.UTC(2026, 11, 4, 11, 0, 0) - index * 60000).toISOString(),
        action: "create" as const,
        targetKind: "task" as const,
        targetId: task.id,
      }));
      const planted = { ...snapshot, activity: events } as unknown as Snapshot;
      const html = renderDashboard(planted, clockAt(TODAY)).html;
      const feed = groupOf(html, "Recent activity");
      const visible = feed.slice(0, feed.indexOf('<details class="activity-earlier">'));
      const earlier = feed.slice(feed.indexOf('<details class="activity-earlier">'));
      for (const event of events.slice(0, 5)) {
        assert.equal(visible.split(`<time datetime="${event.at}">`).length - 1, 1, `${event.at} is initially visible`);
      }
      assert.ok(!visible.includes('<details'), "no disclosure before the five visible rows are read");
      assert.ok(earlier.includes('<summary>15 earlier events</summary>'), "the next fifteen sit behind one disclosure");
      assert.ok(!/<details[^>]*\sopen/.test(feed), "the disclosure starts closed");
      for (const event of events.slice(5, 20)) {
        assert.equal(earlier.split(`<time datetime="${event.at}">`).length - 1, 1, `${event.at} is inside the disclosure`);
      }
      assert.equal(feed.split(`<time datetime="${events[20].at}">`).length - 1, 0, "the oldest is absent");

      // With at most five selected events there is no disclosure at all.
      const few = { ...snapshot, activity: events.slice(0, 5) } as unknown as Snapshot;
      const fewFeed = groupOf(renderDashboard(few, clockAt(TODAY)).html, "Recent activity");
      assert.ok(!fewFeed.includes("activity-earlier"), "no earlier-events disclosure");
      assert.deepEqual(rowsOf(fewFeed).length, 5);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The one stylesheet's Home layout
// ---------------------------------------------------------------------------

describe("home: the one stylesheet scopes its layout to Home", () => {
  /** The default (phone-first) declarations of one class, outside any query. */
  function defaultRule(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\})(?:@media[^{]*\\{)?${escaped}\\{([^}]*)\\}`, "u").exec(UI_STYLE);
    assert.notEqual(match, null, `${selector} is declared`);
    return match![1];
  }

  it("uses one minmax(0,1fr) track with 16 px gaps below the breakpoint", () => {
    const grid = defaultRule(".home-grid");
    assert.match(grid, /display:grid/);
    assert.match(grid, /grid-template-columns:minmax\(0,1fr\)/);
    assert.match(grid, /gap:var\(--space-4\)/);
    assert.ok(UI_STYLE.includes("--space-4:1rem"), "the 16 px step is the shared token");
    assert.match(defaultRule(".home-grid>*"), /min-width:0/);
    assert.match(defaultRule(".home-panel"), /min-width:0/);
    assert.match(defaultRule(".home-panel"), /overflow-wrap:anywhere/);
    // Rows, names and controls keep their own wrapping.
    assert.match(defaultRule(".row"), /flex-wrap:wrap/);
    assert.match(defaultRule(".home-actions"), /flex-wrap:wrap/);
    assert.match(defaultRule(".home-actions .add-engagement>summary"), /overflow-wrap:anywhere/);
  });

  it("gives both panels 2fr/1fr with a 24 px gap at the desktop breakpoint, and a sole panel the lot", () => {
    const desktop = UI_STYLE.slice(UI_STYLE.indexOf("@media (min-width:901px){.home-grid"));
    assert.ok(desktop.length > 0, "the Home desktop block follows the shell's 901 px breakpoint");
    const block = desktop.slice(0, desktop.indexOf("}", desktop.indexOf(".home-single{")) + 1);
    assert.match(block, /grid-template-columns:minmax\(0,2fr\) minmax\(0,1fr\)/);
    assert.match(block, /gap:var\(--space-6\)/);
    assert.ok(UI_STYLE.includes("--space-6:1.5rem"), "the 24 px step is the shared token");
    assert.match(block, /\.home-grid\.home-single\{grid-template-columns:minmax\(0,1fr\)\}/);
    // The Home rules are scoped by class, never by a bare element or the shell.
    assert.ok(!UI_STYLE.includes("main>div{display:grid"), "no unscoped layout rule");
    assert.ok(!UI_STYLE.includes(".grid{grid-template-columns:minmax(0,2fr)"), "the shared .grid is untouched");
  });
});
