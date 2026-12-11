/**
 * Home's secondary column as two independently populated panels: `Recent
 * activity` above `Engagements in progress`, each its own section with its own
 * heading, read from the served `GET /` over the registered HTTP routes.
 *
 * The workspace is a seeded `workspace.json` so the event count and the
 * engagement set are exactly the ones under test; the served document is read
 * by named panel, and the feed's initial and disclosed portions are read
 * separately, so an event in the wrong portion fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readHome, homeText, homeKind, homeIcon, homeField } from "./home-groups.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "activity-panels-"));
  roots.push(dir);
  return dir;
}

/** A valid workspace document: one client, a journal of `count` task events. */
function seededDocument(count: number, longTitle = false): Record<string, unknown> {
  const tasks: Record<string, unknown>[] = [];
  const activity: Record<string, unknown>[] = [];
  for (let index = 1; index <= count; index += 1) {
    tasks.push({
      id: `task-${index}`,
      clientId: "client-1",
      engagementId: "engagement-1",
      title:
        longTitle && index === count
          ? "Reconcile the quarterly revenue forecast against the signed delivery schedule for the northern region"
          : `Task ${index}`,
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
    engagements: [{ id: "engagement-1", clientId: "client-1", name: "Delivery", objectives: "", status: "active" }],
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

async function running(document: Record<string, unknown>): Promise<Running> {
  const dir = tempDir();
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(document), "utf8");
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
      { host: url.hostname, port: url.port, method: "GET", path, headers: { host: url.host }, agent: false },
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

describe("home panels: Recent activity and Engagements in progress are separate sections", () => {
  it("shows the newest five and one closed `1 earlier event` disclosure with six events", async () => {
    const server = await running(seededDocument(6, true));
    try {
      const document = (await get(server.origin, "/")).body;
      const home = readHome(document);
      // The newest five sit in the panel's own initially shown list, and the
      // sixth inside the closed disclosure that names its own count.
      // Each row is one stored event, named by its event id, and shows the task
      // the event is about, so several events on one task stay distinct rows.
      assert.deepEqual(home.activityRows.map((one) => one.id), ["6", "5", "4", "3", "2"]);
      assert.deepEqual(
        home.activityRows.slice(1).map((one) => homeText(one, "title")),
        ["Task 5", "Task 4", "Task 3", "Task 2"],
        "each row names the record its event is about",
      );
      assert.deepEqual(home.earlierActivityRows.map((one) => one.id), ["1"], "the sixth event sits in the disclosure");
      assert.equal(home.earlierSummary, "1 earlier event");
      assert.equal(home.earlierOpen, false, "the disclosure is closed in the served markup");
      // Neither list repeats an event, and the two together are the whole feed.
      assert.deepEqual(home.activityRows.filter((one) => home.earlierActivityRows.some((two) => two.id === one.id)), []);
      assert.equal(home.activityRows.length + home.earlierActivityRows.length, 6);
      // The earliest event's own target link and its stored instant are in the
      // disclosed slice, and each event reads its kind, title, ancestry and action.
      const earliest = home.earlierActivityRows[0]!;
      assert.equal(homeText(earliest, "title"), "Task 1");
      assert.ok(earliest.links.some((one) => one.href === "/tasks/task-1" && one.text === "Task 1"));
      assert.equal(homeField(earliest, "meta").datetime, "2026-11-22T11:01:00.000Z");
      for (const row of [...home.activityRows, ...home.earlierActivityRows]) {
        assert.equal(homeKind(row), "task", "each event carries its target's kind");
        assert.equal(homeIcon(row), "tasks", "each event carries the family glyph");
        assert.equal(homeText(row, "action"), "Created", "each event reads its past-tense action");
        assert.match(homeField(row, "meta").datetime, /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(homeText(row, "ancestry"), "Acme \u00b7 Delivery", "each event reads its two linked context names, joined once");
        assert.ok(row.links.some((one) => one.href === "/clients/client-1" && one.text === "Acme"));
        assert.ok(row.links.some((one) => one.href === "/engagements/engagement-1" && one.text === "Delivery"));
      }
      assert.deepEqual(
        [...home.activityRows, ...home.earlierActivityRows].map((row) => homeText(row, "title")).slice(1),
        ["Task 5", "Task 4", "Task 3", "Task 2", "Task 1"],
        "document order is newest first through the disclosed slice",
      );
    } finally {
      await server.close();
    }
  });

  it("shows one Delivery row under Acme with its Active status and skips the completed sibling", async () => {
    const server = await running({
      ...seededDocument(6),
      nextIds: { clients: 2, engagements: 3, projects: 1, tasks: 7, items: 1, meetings: 1 },
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Delivery", objectives: "", status: "active" },
        { id: "engagement-2", clientId: "client-1", name: "Finished work", objectives: "", status: "completed" },
      ],
    });
    try {
      const document = (await get(server.origin, "/")).body;
      const home = readHome(document);
      const engagements = home.panels.find((one) => one.panel === "engagements")!;
      assert.deepEqual(engagements.rows.map((one) => one.id), ["engagement-1"], "exactly one engagement row");
      const row = engagements.rows[0]!;
      assert.equal(homeText(row, "title"), "Delivery", "its Delivery title");
      assert.ok(row.links.some((one) => one.href === "/engagements/engagement-1" && one.text === "Delivery"), "its Delivery link");
      assert.ok(row.links.some((one) => one.href === "/clients/client-1" && one.text === "Acme"), "its Acme client link");
      assert.equal(homeText(row, "status"), "Active", "its stored status reads as words");
      assert.equal(homeText(row, "initials").includes("Finished work"), false, "a completed sibling is not listed");
      assert.deepEqual(home.engagementRows.map((one) => one.id), ["engagement-1"], "the completed sibling is skipped");
      // Recent activity is a separate, independently populated panel above it.
      assert.deepEqual(home.panels.map((one) => one.panel), ["activity", "engagements"], "the feed comes above the engagements");
    } finally {
      await server.close();
    }
  });

  it("omits both panels when neither eligible engagements nor visible events exist", async () => {
    const document = seededDocument(0);
    const server = await running({
      ...document,
      nextIds: { clients: 2, engagements: 2, projects: 1, tasks: 1, items: 1, meetings: 1 },
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Done", objectives: "", status: "completed" }],
    });
    try {
      const body = (await get(server.origin, "/")).body;
      assert.ok(!body.includes("<h2>Recent activity</h2>"), "no empty feed panel");
      assert.ok(!body.includes("<h2>Engagements in progress</h2>"), "no empty engagement panel");
      assert.ok(!body.includes('<div class="home-panel home-secondary">'), "the secondary column is not drawn at all");
      assert.ok(body.includes('class="home-grid home-single"'), "the agenda takes the whole width");
      assert.ok(!body.includes("No recorded activity yet."));
    } finally {
      await server.close();
    }
  });
});

describe("home panels: the single-column stack at phone width", () => {
  it("scopes the stack, the connector, the rows and the disclosure to Home", () => {
    // The stack is one column until the 901 px two-column breakpoint, so at
    // 390 px the two panels simply follow one another in source order.
    assert.match(UI_STYLE, /\.home-secondary\{display:flex;flex-direction:column;/);
    assert.match(
      UI_STYLE,
      /@media \(min-width:901px\)\{\.home-grid\{grid-template-columns:minmax\(0,2fr\) minmax\(0,1fr\)/,
      "the two-column breakpoint is the existing 901 px one",
    );
    assert.doesNotMatch(
      UI_STYLE.replace(/@media \(min-width:901px\)[^{]*\{[^}]*\{[^}]*\}[^}]*\}/g, ""),
      /\.home-secondary\{display:grid/,
      "the stack is never a grid",
    );
    // The connector between neighbours, and the text tracks that shrink so a
    // long linked title wraps instead of widening the document.
    assert.match(
      UI_STYLE,
      /\.home-secondary \.activity-list>li\.row,\.home-secondary \.activity-earlier ol>li\.row\{[^}]*grid-template-columns:30px minmax\(0,1fr\)/,
    );
    assert.match(UI_STYLE, /\.activity-body\{[^}]*min-width:0;overflow-wrap:anywhere/);
    assert.match(UI_STYLE, /\.activity-body \.target>a\{[^}]*overflow-wrap:anywhere/);
    assert.match(UI_STYLE, /\.eng-body\{[^}]*min-width:0;overflow-wrap:anywhere/);
    // The earlier-events control is in normal flow in the panel footer, sized
    // as a real target, so it stays reachable at 390 px.
    assert.match(UI_STYLE, /\.home-secondary \.activity-earlier\{border-top:1px solid var\(--divider\);min-width:0\}/);
    assert.match(UI_STYLE, /\.home-secondary \.activity-earlier>summary\{[^}]*min-height:44px/);
    assert.match(UI_STYLE, /\.home-secondary \.activity-earlier>ol\{[^}]*padding:var\(--space-0\) var\(--space-4\)/);
    // The disclosure is one ordered list under one rule, in normal flow.
    assert.match(UI_STYLE, /\.home-secondary \.activity-earlier\{border-top:1px solid var\(--divider\);min-width:0\}/);
    assert.match(UI_STYLE, /\.home-secondary \.activity-earlier\[open\]>summary \.ico\{transform:rotate\(180deg\)\}/);
    assert.doesNotMatch(UI_STYLE, /\.home-secondary \.engagement-list\{[^}]*list-style/);
  });
});
