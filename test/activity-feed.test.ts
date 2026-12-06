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
import { unescapeHtml } from "./fixtures/transcript-http.ts";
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

/** The two portions of the Recent activity feed, each read on its own. */
function feedOf(document: string): Portions {
  const start = document.indexOf("<h2>Recent activity</h2>");
  if (start < 0) {
    return { present: false, initial: [], earlier: [], summary: null, open: false, timeText: [] };
  }
  const end = document.indexOf("</section>", start);
  const section = document.slice(start, end < 0 ? undefined : end);
  const at = section.indexOf("<details");
  const initialPart = at < 0 ? section : section.slice(0, at);
  const earlierPart = at < 0 ? "" : section.slice(at);
  const ids = (part: string): string[] =>
    [...part.matchAll(/<span class="target"><a href="\/tasks\/([^"/]+)"/g)].map((match) =>
      unescapeHtml(match[1]),
    );
  const summary = /<summary>([^<]+)<\/summary>/.exec(earlierPart);
  const summaryTag = /<details[^>]*>/.exec(earlierPart);
  return {
    present: true,
    initial: ids(initialPart),
    earlier: ids(earlierPart),
    summary: summary === null ? null : unescapeHtml(summary[1]),
    open: summaryTag !== null && new RegExp("\\sopen\\b").test(summaryTag[0]),
    timeText: [...section.matchAll(/<time datetime="[^"]+">([^<]+)<\/time>/g)].map((match) =>
      unescapeHtml(match[1]),
    ),
  };
}

/** The task ids of the newest `count` events, newest first. */
function newestFirst(count: number): string[] {
  const ids: string[] = [];
  for (let index = count; index >= 1; index -= 1) ids.push(`task-${index}`);
  return ids;
}

describe("home feed: five visible rows and one closed disclosure", () => {
  it("shows rows 21 through 17 and hides 16 through 2, with event 1 absent", async () => {
    const server = await running(21);
    try {
      const feed = feedOf((await get(server.origin, "/")).body);
      assert.ok(feed.present, "a populated feed renders its section");
      assert.deepEqual(feed.initial, ["task-21", "task-20", "task-19", "task-18", "task-17"]);
      assert.equal(feed.summary, "15 earlier events");
      assert.equal(feed.open, false, "the only disclosure is closed in the served markup");
      const expectedEarlier: string[] = [];
      for (let index = 16; index >= 2; index -= 1) expectedEarlier.push(`task-${index}`);
      assert.deepEqual(feed.earlier, expectedEarlier, "the disclosure holds 16 through 2");
      assert.ok(!feed.initial.includes("task-1"), "event 1 is absent");
      assert.ok(!feed.earlier.includes("task-1"), "event 1 is absent from both portions");
      assert.deepEqual(
        feed.initial.filter((id) => feed.earlier.includes(id)),
        [],
        "the lists do not overlap",
      );
      assert.equal(feed.initial.length + feed.earlier.length, 20, "exactly the 20-event window");
      for (const text of feed.timeText) {
        assert.doesNotMatch(text, /UTC/, "no visible timestamp is an absolute UTC clock");
      }
    } finally {
      await server.close();
    }
  });

  it("shows five rows and one row under `1 earlier event` with six events", async () => {
    const server = await running(6);
    try {
      const feed = feedOf((await get(server.origin, "/")).body);
      assert.deepEqual(feed.initial, newestFirst(6).slice(0, 5));
      assert.deepEqual(feed.earlier, ["task-1"]);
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
        const feed = feedOf((await get(server.origin, "/")).body);
        assert.ok(feed.present, `${count} events render the section`);
        assert.deepEqual(feed.initial, newestFirst(count), `${count} events all appear`);
        assert.deepEqual(feed.earlier, [], `${count} events leave no disclosure`);
        assert.equal(feed.summary, null, `${count} events carry no summary`);
      } finally {
        await server.close();
      }
    }
    const server = await running(0);
    try {
      const document = (await get(server.origin, "/")).body;
      assert.equal(feedOf(document).present, false, "an empty feed emits no section");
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
      const actions = [...html.matchAll(/<span class="action">([^<]+)<\/span> \u00b7 <time /g)].map(
        (match) => match[1],
      );
      assert.deepEqual(actions, ["Edited", "Created"], "the tie breaks by descending id");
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
      const rows = [...html.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)]
        .map((match) => match[1])
        .filter((row) => row.includes('class="activity-inline activity-body"'));
      assert.equal(rows.length, 2);
      const clientRow = rows.find((row) => !row.includes("/engagements/"))!;
      const engagementRow = rows.find((row) => row.includes(`href="/engagements/${engagement.id}"`))!;
      assert.equal(clientRow.split(`href="/clients/${client.id}"`).length - 1, 1, "a client target is linked once");
      assert.ok(!clientRow.includes("/engagements/"), "a client target has no engagement link");
      assert.equal(engagementRow.split(`href="/engagements/${engagement.id}"`).length - 1, 1, "an engagement target is linked once");
      assert.ok(engagementRow.includes(`client <a href="/clients/${client.id}">North &amp; Co</a>`));
      // The kind tile is decoration; the linked title leads the connected body
      // and the action-with-age line sits under it.
      assert.match(clientRow, /<span class="event-icon client" aria-hidden="true"><svg class="ico"[^>]*>/);
      assert.match(clientRow, /<span class="activity-inline activity-body"><span class="target"><a href="\/clients\//);
      assert.match(clientRow, /<small class="activity-meta"><span class="action">Created<\/span> \u00b7 <time datetime="[^"]+">/);
    } finally {
      await store.close();
    }
  });
});
