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
import { unescapeHtml } from "./fixtures/transcript-http.ts";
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

/** One named panel's own section, from its heading to its own closing tag. */
function panelOf(document: string, title: string): string {
  const at = document.indexOf(`<h2>${title}</h2>`);
  assert.ok(at >= 0, `Home shows the ${title} panel`);
  const start = document.lastIndexOf("<section", at);
  const end = document.indexOf("</section>", at);
  return document.slice(start, end + "</section>".length);
}

/** The two portions of the Recent activity panel, read separately. */
function feedOf(panel: string): {
  readonly initial: string[];
  readonly earlier: string[];
  readonly summary: string | null;
  readonly open: boolean;
} {
  const at = panel.indexOf("<details");
  const initialPart = at < 0 ? panel : panel.slice(0, at);
  const earlierPart = at < 0 ? "" : panel.slice(at);
  const ids = (part: string): string[] =>
    [...part.matchAll(/<span class="target"><a href="\/tasks\/([^"/]+)"/g)].map((match) =>
      unescapeHtml(match[1]),
    );
  const summary = /<summary>([^<]*)/.exec(earlierPart);
  const detailsTag = /<details[^>]*>/.exec(earlierPart);
  return {
    initial: ids(initialPart),
    earlier: ids(earlierPart),
    summary: summary === null ? null : unescapeHtml(summary[1]),
    open: detailsTag !== null && /\sopen\b/.test(detailsTag[0]),
  };
}

describe("home panels: Recent activity and Engagements in progress are separate sections", () => {
  it("shows the newest five and one closed `1 earlier event` disclosure with six events", async () => {
    const server = await running(seededDocument(6, true));
    try {
      const document = (await get(server.origin, "/")).body;
      const feed = panelOf(document, "Recent activity");
      const portions = feedOf(feed);
      assert.deepEqual(portions.initial, ["task-6", "task-5", "task-4", "task-3", "task-2"]);
      assert.deepEqual(portions.earlier, ["task-1"], "the sixth event sits in the disclosure");
      assert.equal(portions.summary, "1 earlier event");
      assert.equal(portions.open, false, "the disclosure is closed in the served markup");
      // Neither list repeats an event, and the two together are the whole feed.
      assert.deepEqual(portions.initial.filter((id) => portions.earlier.includes(id)), []);
      assert.equal(portions.initial.length + portions.earlier.length, 6);
      // The earliest event's target link and its time element are in the disclosure.
      const disclosure = feed.slice(feed.indexOf("<details"));
      assert.ok(disclosure.includes('href="/tasks/task-1" class="ui-link">Task 1</a>'));
      assert.match(disclosure, /<time datetime="2026-11-22T11:01:00\.000Z">/);
      // Each event is one list row with a decorative kind tile, its linked
      // title, its ancestry and its past-tense action.
      const rows = [...feed.matchAll(/<li class="row"[^>]*>[\s\S]*?<\/li>/g)].map((match) => match[0]);
      assert.equal(rows.length, 6);
      for (const row of rows) {
        assert.match(row, /<span class="event-icon task" aria-hidden="true"><svg class="ico"/);
        assert.match(row, /<span class="action">Created<\/span> · <time datetime="[^"]+">/);
        assert.ok(row.includes('client <a href="/clients/client-1">Acme</a>'), "each event links its client");
        assert.ok(row.includes('engagement <a href="/engagements/engagement-1">Delivery</a>'));
      }
      assert.deepEqual(
        rows.map((row) => /href="\/tasks\/([^"/]+)"/.exec(row)![1]),
        ["task-6", "task-5", "task-4", "task-3", "task-2", "task-1"],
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
      const panel = panelOf(document, "Engagements in progress");
      const tiles = [...panel.matchAll(/<div class="mini-eng"[^>]*>[\s\S]*?<\/div>/g)].map((match) => match[0]);
      assert.equal(tiles.length, 1, "exactly one engagement tile");
      const row = tiles[0];
      assert.ok(row.includes('href="/engagements/engagement-1" class="ui-link">Delivery</a>'), "its Delivery link");
      assert.ok(row.includes('<a href="/clients/client-1">Acme</a>'), "its Acme client link");
      assert.match(row, /<span class="badge badge-info" data-tone="info">Active<\/span>/);
      assert.ok(!panel.includes("Finished work"), "a completed sibling is not listed");
      assert.ok(!panel.includes("active</"), "the stored token never reaches the reader raw");
      // The client's initials tile is decoration; the client name is the text.
      assert.match(row, /<span class="client-tile" aria-hidden="true">A<\/span>/);
      // The panel is not a generic group: no `ul.rows` and no `li.row` in it.
      assert.ok(!panel.includes('<ul class="rows engagement-list">'), "no generic group list");
      assert.ok(!/<li class="row"/.test(panel), "an engagement tile is not a generic task row");
      // Recent activity is a separate, independently populated section above it.
      const feed = panelOf(document, "Recent activity");
      assert.ok(
        document.indexOf(feed) < document.indexOf(panel),
        "Recent activity appears above Engagements in progress in the served markup",
      );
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
