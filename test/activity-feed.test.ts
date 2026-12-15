/**
 * The Home feed over the real registered HTTP routes: the newest five visible
 * events render directly and every older one sits in one closed native
 * disclosure, so a reader with no script sees the newest five at once and can
 * open the rest. Both portions are read separately, so an event in the wrong
 * one fails.
 *
 * Each workspace is a seeded `workspace.json` with an explicit journal, so the
 * event count is exactly the number under test and the events number 1..N in
 * increasing time order.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  readHome,
  homeText,
  homeKind,
  homeIcon,
  homeField,
  type HomeRow,
} from "./home-groups.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "activity-feed-"));
  roots.push(dir);
  return dir;
}

/** A valid workspace document holding `count` tasks and `1..count` events. */
function seededDocument(count: number): Record<string, unknown> {
  const tasks: Record<string, unknown>[] = [];
  const activity: Record<string, unknown>[] = [];
  for (let index = 1; index <= count; index += 1) {
    tasks.push({
      id: `task-${index}`,
      clientId: "client-1",
      engagementId: "engagement-1",
      title: `Task ${index}`,
      status: "open",
      priority: "normal",
      owner: "",
      context: "",
    });
    activity.push({
      id: index,
      at: new Date(Date.UTC(2026, 10, 22, 11, 0, 0) + index * 60_000).toISOString(),
      action: "create",
      targetKind: "task",
      targetId: `task-${index}`,
    });
  }
  return {
    schemaVersion: 6,
    clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
    engagements: [{ id: "engagement-1", clientId: "client-1", name: "Delivery", objectives: "", status: "planned" }],
    projects: [],
    tasks,
    items: [],
    meetings: [],
    transcripts: [],
    activity,
    nextActivityId: count + 1,
    nextIds: { clients: 2, engagements: 2, projects: 1, tasks: count + 1, items: 1, meetings: 1 },
  };
}

interface Running {
  readonly origin: string;
  readonly close: () => Promise<void>;
}

/** Seed `count` events into a fresh workspace and serve it over loopback HTTP. */
async function running(count: number): Promise<Running> {
  const dir = tempDir();
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(seededDocument(count)), "utf8");
  const store = await openStore(dir);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

function get(base: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method: "GET",
        path,
        headers: { host: url.host },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

interface Portions {
  readonly present: boolean;
  readonly initial: string[];
  readonly earlier: string[];
  readonly summary: string | null;
  readonly open: boolean;
  readonly timeText: string[];
}

/**
 * Read Home's Recent activity panel through the Home reader: its initially
 * shown rows, the rows inside its disclosure, that disclosure's own summary and
 * open state. An absent panel reads as undefined, so an empty feed is
 * distinguishable from a feed with no rows.
 */
function readFeed(document: string): {
  readonly initial: readonly HomeRow[];
  readonly earlier: readonly HomeRow[];
  readonly summary: string;
  readonly open: boolean;
} | undefined {
  const home = readHome(document);
  const feed = home.panels.find((one) => one.panel === "activity");
  if (feed === undefined) return undefined;
  return {
    initial: home.activityRows,
    earlier: home.earlierActivityRows,
    summary: home.earlierSummary,
    open: home.earlierOpen,
  };
}

/** The task titles of the newest `count` events, newest first. */
function newestFirst(count: number): string[] {
  const titles: string[] = [];
  for (let index = count; index >= 1; index -= 1) titles.push(`Task ${index}`);
  return titles;
}

/** The titles the feed's rows link, in order. */
function titlesOf(rows: readonly HomeRow[]): string[] {
  return rows.map((row) => homeText(row, "title"));
}

describe("home feed: five visible rows and one closed disclosure", () => {
  it("shows rows 21 through 17 and hides 16 through 2, with event 1 absent", async () => {
    const server = await running(21);
    try {
      const feed = readFeed((await get(server.origin, "/")).body);
      assert.ok(feed !== undefined, "a populated feed renders its section");
      assert.deepEqual(titlesOf(feed.initial), ["Task 21", "Task 20", "Task 19", "Task 18", "Task 17"]);
      assert.equal(feed.summary, "15 earlier events");
      assert.equal(feed.open, false, "the only disclosure is closed in the served markup");
      const expectedEarlier: string[] = [];
      for (let index = 16; index >= 2; index -= 1) expectedEarlier.push(`Task ${index}`);
      assert.deepEqual(titlesOf(feed.earlier), expectedEarlier, "the disclosure holds 16 through 2");
      assert.ok(!titlesOf(feed.initial).includes("Task 1"), "event 1 is absent");
      assert.ok(!titlesOf(feed.earlier).includes("Task 1"), "event 1 is absent from both portions");
      assert.deepEqual(
        feed.initial.filter((row) => feed.earlier.some((two) => two.id === row.id)),
        [],
        "the lists do not overlap",
      );
      assert.equal(feed.initial.length + feed.earlier.length, 20, "exactly the 20-event window");
      for (const row of [...feed.initial, ...feed.earlier]) {
        assert.doesNotMatch(homeText(row, "meta"), /UTC/, "no visible timestamp is an absolute UTC clock");
      }
    } finally {
      await server.close();
    }
  });

  it("shows five rows and one row under `1 earlier event` with six events", async () => {
    const server = await running(6);
    try {
      const feed = readFeed((await get(server.origin, "/")).body)!;
      assert.deepEqual(titlesOf(feed.initial), newestFirst(6).slice(0, 5));
      assert.deepEqual(titlesOf(feed.earlier), ["Task 1"]);
      assert.equal(feed.summary, "1 earlier event");
      assert.equal(feed.open, false);
    } finally {
      await server.close();
    }
  });

  it("shows every row and no disclosure from one to five events, and no section at zero", async () => {
    for (const count of [1, 2, 3, 4, 5]) {
      const server = await running(count);
      try {
        const feed = readFeed((await get(server.origin, "/")).body);
        assert.ok(feed !== undefined, `${count} events render the section`);
        assert.deepEqual(titlesOf(feed.initial), newestFirst(count), `${count} events all appear`);
        assert.deepEqual(feed.earlier, [], `${count} events leave no disclosure`);
        assert.equal(feed.summary, "", `${count} events carry no summary`);
      } finally {
        await server.close();
      }
    }
    const server = await running(0);
    try {
      const document = (await get(server.origin, "/")).body;
      assert.equal(readFeed(document), undefined, "an empty feed emits no section");
      assert.ok(!document.includes("No recorded activity yet."), "and no empty-state sentence");
    } finally {
      await server.close();
    }
  });
});

describe("home feed: eligibility, ties and current links", () => {
  it("puts the higher event id first on a tie and skips missing and archived targets", async () => {
    const { renderDashboard } = await import("../src/dashboard.ts");
    const dir = tempDir();
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seededDocument(4)), "utf8");
    const store = await openStore(dir);
    try {
      await store.setArchived("task", "task-4", true);
      const snapshot = store.snapshot();
      const at = "2026-11-22T11:59:00.000Z";
      const planted = {
        ...snapshot,
        activity: [
          // Two events share one instant: the higher id must come first.
          { id: 10, at, action: "create" as const, targetKind: "task" as const, targetId: "task-1" },
          { id: 11, at, action: "edit" as const, targetKind: "task" as const, targetId: "task-1" },
          // A missing target and an effectively archived one take no slot; the
          // eligible events still fill their expected positions.
          { id: 12, at: "2026-11-22T11:59:30.000Z", action: "create" as const, targetKind: "task" as const, targetId: "task-missing" },
          { id: 13, at: "2026-11-22T11:59:20.000Z", action: "create" as const, targetKind: "task" as const, targetId: "task-4" },
        ],
      };
      const html = renderDashboard(planted as never, new Date(2026, 10, 22, 12, 0, 0)).html;
      const feed = readFeed(html)!;
      assert.deepEqual(
        titlesOf(feed.initial).map((title, at) => `${title} ${homeText(feed.initial[at]!, "action")}`),
        ["Task 1 Edited", "Task 1 Created"],
        "the tie breaks by descending id",
      );
      assert.ok(!html.includes("task-missing"), "a missing target is never rendered");
      assert.ok(!html.includes('href="/tasks/task-4"'), "an archived target is never rendered");
    } finally {
      await store.close();
    }
  });
});

describe("home feed: target ancestry", () => {
  it("links a client target once and an engagement target only to its client", async () => {
    const { renderDashboard } = await import("../src/dashboard.ts");
    const dir = tempDir();
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seededDocument(2)), "utf8");
    const store = await openStore(dir);
    try {
      const client = await store.createClient({ name: "North & Co" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer" });
      const at = "2026-11-22T11:59:00.000Z";
      const planted = {
        ...store.snapshot(),
        activity: [
          { id: 20, at, action: "create" as const, targetKind: "client" as const, targetId: client.id },
          { id: 21, at, action: "create" as const, targetKind: "engagement" as const, targetId: engagement.id },
        ],
      };
      const html = renderDashboard(planted as never, new Date(2026, 10, 22, 12, 0, 0)).html;
      const feed = readFeed(html)!;
      assert.deepEqual(feed.initial.map((row) => homeText(row, "title")), ["Retainer", "North & Co"], "one row per event, newest first");
      const [engagementRow, clientRow] = feed.initial;
      assert.equal(clientRow!.links.filter((one) => one.href === `/clients/${client.id}`).length, 1, "a client target is linked once");
      assert.ok(!clientRow!.links.some((one) => one.href.includes("/engagements/")), "a client target has no engagement link");
      assert.ok(!clientRow!.fields.some((one) => one.name === "ancestry"), "a client target has no ancestry line");
      assert.equal(engagementRow!.links.filter((one) => one.href === `/engagements/${engagement.id}`).length, 1, "an engagement target is linked once");
      assert.equal(homeText(engagementRow!, "ancestry"), "North & Co", "an engagement target links its client only");
      assert.ok(engagementRow!.links.some((one) => one.href === `/clients/${client.id}` && one.text === "North & Co"));
      // The kind tile names the target's family; the linked title leads the body
      // and the action-with-age line sits beside it.
      assert.equal(homeKind(clientRow!), "client");
      assert.equal(homeIcon(clientRow!), "clients");
      assert.equal(homeText(clientRow!, "action"), "Created");
      assert.match(homeField(clientRow!, "meta").datetime, /^2026-11-22T/);
    } finally {
      await store.close();
    }
  });

  it("qualifies every coincident family's own target title and keeps the preceding levels as ancestors", async () => {
    // Three coincident levels and a fourth distinct name: every target family
    // is read by its own title link, so a project's appearance as an ancestor
    // can never satisfy a project-event assertion, and each row names its own
    // target once.
    const { renderDashboard } = await import("../src/dashboard.ts");
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Northwind Advisory" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Northwind Advisory" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Northwind Advisory" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        title: "Draft", dueDate: "2026-11-21",
      });
      const item = await store.createItem({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        kind: "blocker", title: "Blocker", state: "open",
      });
      const meeting = await store.createMeeting({
        clientId: client.id, engagementId: engagement.id, title: "Kickoff", date: "2026-11-22",
      });
      const html = renderDashboard(store.snapshot(), new Date(2026, 10, 22, 12, 0, 0)).html;
      const feed = readFeed(html)!;
      const rows = [...feed.initial, ...feed.earlier];
      const titleOfTarget = (href: string): HomeRow | undefined =>
        rows.find((row) => row.links.some((one) => one.href === href && one.text === homeText(row, "title")));
      const qualified = "Northwind Advisory";
      const titles: [string, string, string, string[]][] = [
        ["/clients/client-1", qualified, "", ["/clients/client-1"]],
        ["/engagements/engagement-1", `${qualified} (Engagement #1)`, `${qualified} (Client #1)`,
          ["/engagements/engagement-1", "/clients/client-1"]],
        ["/projects/project-1", `${qualified} (Project #1)`, `${qualified} (Client #1) \u00b7 ${qualified} (Engagement #1)`,
          ["/projects/project-1", "/clients/client-1", "/engagements/engagement-1"]],
        ["/tasks/task-1", "Draft",
          `${qualified} (Client #1) \u00b7 ${qualified} (Engagement #1) \u00b7 ${qualified} (Project #1)`,
          ["/tasks/task-1", "/clients/client-1", "/engagements/engagement-1", "/projects/project-1"]],
        ["/items/item-1", "Blocker",
          `${qualified} (Client #1) \u00b7 ${qualified} (Engagement #1) \u00b7 ${qualified} (Project #1)`,
          ["/items/item-1", "/clients/client-1", "/engagements/engagement-1", "/projects/project-1"]],
        ["/meetings/meeting-1", "Kickoff",
          `${qualified} (Client #1) \u00b7 ${qualified} (Engagement #1)`,
          ["/meetings/meeting-1", "/clients/client-1", "/engagements/engagement-1"]],
      ];
      for (const [href, title, ancestry, links] of titles) {
        const row = titleOfTarget(href);
        assert.notEqual(row, undefined, `${href} has its own row, identified by its title link`);
        assert.equal(homeText(row!, "title"), title, `${href} names its own target, qualified when it is a hierarchy level`);
        assert.equal(homeText(row!, "ancestry"), ancestry, `${href} shows only its actual ancestors`);
        assert.deepEqual(row!.links.map((one) => one.href), links, `${href} links its target once, then its parents in order`);
      }
      // A task names its target once: the project never repeats as a title.
      assert.equal(homeText(titleOfTarget("/tasks/task-1")!, "title"), "Draft");
      assert.equal(titles.length, 6, "all six target families are covered");
    } finally {
      await store.close();
    }
  });

  it("keeps the abbreviated context for distinct names and discloses an ambiguous older event", async () => {
    // Six events: the newest five are ordinary unique names, so their ancestry
    // is abbreviated to client and engagement as before, and the sixth is an
    // ambiguous project event inside the closed earlier-events disclosure.
    const { renderDashboard } = await import("../src/dashboard.ts");
    const store = await openStore(tempDir());
    try {
      // The coincident hierarchy is created first, so its project event is the
      // oldest and lands inside the closed earlier-events disclosure.
      const ambiguousClient = await store.createClient({ name: "Northwind Advisory" });
      const ambiguousEngagement = await store.createEngagement({ clientId: ambiguousClient.id, name: "Northwind Advisory" });
      const ambiguousProject = await store.createProject({ engagementId: ambiguousEngagement.id, name: "Northwind Advisory" });
      const client = await store.createClient({ name: "Harbor" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Rollout" });
      for (let index = 1; index <= 5; index += 1) {
        await store.createTask({
          clientId: client.id, engagementId: engagement.id, projectId: project.id,
          title: `Task ${index}`, dueDate: "2026-11-21",
        });
      }
      const html = renderDashboard(store.snapshot(), new Date(2026, 10, 22, 12, 0, 0)).html;
      const feed = readFeed(html)!;
      // Ordinary names keep the abbreviated client-and-engagement context, with
      // no project exposed and no qualifier added.
      const taskRow = feed.initial.find((row) => homeText(row, "title") === "Task 5");
      assert.notEqual(taskRow, undefined, "an ordinary task event is in the lead rows");
      assert.equal(homeText(taskRow!, "ancestry"), "Harbor \u00b7 Retainer");
      assert.deepEqual(
        taskRow!.links.slice(1).map((one) => one.href),
        [`/clients/${client.id}`, `/engagements/${engagement.id}`],
      );
      // The coincident project event is the oldest, so it sits in the closed
      // earlier-events disclosure and still carries its qualified target.
      const earlierProject = feed.earlier.find(
        (row) => homeText(row, "title") === "Northwind Advisory (Project #1)" &&
          row.links.some((one) => one.href === "/projects/project-1"),
      );
      assert.notEqual(earlierProject, undefined, "the ambiguous project event is disclosed with its qualified title");
      assert.equal(
        homeText(earlierProject!, "ancestry"),
        "Northwind Advisory (Client #1) \u00b7 Northwind Advisory (Engagement #1)",
      );
      assert.ok(feed.earlier.length >= 1, "the earlier-events disclosure holds the older event");
      assert.equal(feed.summary, `${feed.earlier.length} earlier ${feed.earlier.length === 1 ? "event" : "events"}`);
      assert.equal(ambiguousEngagement.id, "engagement-1");
      assert.equal(ambiguousProject.id, "project-1");
      assert.equal(feed.initial.length, 5, "the lead keeps its five rows");
    } finally {
      await store.close();
    }
  });
});
