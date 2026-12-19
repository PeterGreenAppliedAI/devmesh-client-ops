/**
 * The phone bar's two acceptance cases (D1 and D2), read from the pages the
 * application serves with the shared shell reader.
 *
 * D1: a client detail page opens with an icon-only Menu, the DevMesh home link
 * and New record fully visible from left to right in one navy bar, and the
 * client banner is the first block after one content inset; following New
 * record then Client opens `/clients/new` with the same one-row bar above the
 * New client introduction.
 *
 * D2: opening Menu on a project task reveals the stored ancestry in order —
 * client, engagement, project — with each link leading to its own detail page,
 * and following Home or Tasks from Menu opens that page with the same closed
 * Menu, wordmark and New record row above its introduction.
 *
 * The Location fragment is the phone Menu's first row and, at 901 px, the top
 * bar's own row: one fragment, read from either presentation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Client, type Engagement, type Project, type Store, type Task } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { readShell } from "./shell-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-bar-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(origin: string, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, origin), { method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

async function running(): Promise<{ readonly origin: string; readonly store: Store; close(): Promise<void> }> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** Northwind Advisory with the Q1 growth plan's Pricing review and its task. */
async function northwind(store: Store): Promise<{
  readonly client: Client;
  readonly engagement: Engagement;
  readonly project: Project;
  readonly task: Task;
}> {
  const client = await store.createClient({ name: "Northwind Advisory" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Q1 growth plan", status: "planned" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Pricing review", status: "planned" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Price the pilot",
    status: "open",
  });
  return { client, engagement, project, task };
}

describe("phone bar: D1 one navy row and one content inset", () => {
  it("opens a client page on Menu, the wordmark and New record, above the banner", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      for (const path of [`/clients/${w.client.id}`, "/clients/new", "/"]) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, `${path} answers a GET`);
        const shell = readShell(reply.body);
        // The three closed controls, in DOM order: the icon-only Menu named in
        // words, the linked DevMesh wordmark, then New record.
        const controls = shell.barControls();
        assert.equal(controls[0]?.name, "Menu", `${path}: the Menu leads the bar`);
        assert.match(controls[1]?.name ?? "", /^DevMesh\s*Client operations$/, `${path}: the wordmark sits second`);
        assert.equal(controls[2]?.name, "New record", `${path}: New record trails the bar`);
        const menu = shell.menu();
        assert.equal(menu.disclosure.name, "Menu", `${path}: the Menu takes its accessible name from its label`);
        assert.equal(menu.disclosure.summary, "", `${path}: the closed Menu prints no text of its own`);
        assert.equal(menu.disclosure.open, false, `${path}: Menu arrives closed`);
        assert.equal(shell.newRecord().disclosure.open, false, `${path}: New record arrives closed`);
        const brand = shell.topBrand();
        assert.equal(brand.href, "/", `${path}: the wordmark is the one destination home`);
        assert.match(brand.label, /^DevMesh.*Client operations$/, `${path}: the two-line wordmark names the product`);
        // The Location fragment lives inside the Menu as its first row, so the
        // closed bar above the content carries nothing else.
        assert.equal(shell.locationTitles("menu")[0], "Workspace", `${path}: the Menu holds the Location root`);
        // New record stays a separate native disclosure with its five links.
        assert.deepEqual(
          shell.newRecord().links.map((link) => [link.label, link.href]),
          [
            ["Client", "/clients/new"],
            ["Task", "/new/task"],
            ["Work item", "/new/work-item"],
            ["Meeting", "/new/meeting"],
            ["Time entry", "/new/time-entry"],
          ],
          `${path}: the five creation labels and destinations`,
        );
      }
      // The client banner is the first block inside main, under the one inset:
      // the client page's h1 sits in its own banner rather than beside it.
      const detail = await send(server.origin, `/clients/${w.client.id}`);
      const shell = readShell(detail.body);
      const first = shell.main().children[0];
      assert.ok(first !== undefined, "main opens on the client banner");
      assert.equal(first.tag, "header", "the client banner is the first block inside main");
      assert.ok(
        first.attrs.some((entry) => entry.name === "data-client-header"),
        "the first block is the client's own banner",
      );
      // The creation page carries the same one-row bar above its own heading.
      const create = readShell((await send(server.origin, "/clients/new")).body);
      assert.deepEqual(create.headings(), ["New client"], "the New client introduction opens the content");
      assert.equal(create.main().children[0]?.tag, "h1", "directly under the bar");
      // The one inset is the shared main's own top padding, on the 24 px token,
      // with the grid's row gap closed and the banner's own top margin cleared.
      assert.match(UI_STYLE, /\.layout\{display:grid;[^}]*gap:var\(--space-0\) var\(--space-0\)/, "the phone grid closes its row gap");
      assert.match(UI_STYLE, /main\{padding:var\(--space-6\) var\(--space-0\) var\(--space-4\)/, "main carries the one 24 px top inset");
      assert.match(UI_STYLE, /\.content \.client-header\{margin-top:var\(--space-0\)\}/, "the banner's own top margin is cleared there");
    } finally {
      await server.close();
    }
  });
});

describe("phone bar: D2 the open Menu exposes the linked ancestry", () => {
  it("offers client, engagement and project in order and follows Home or Tasks", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      const reply = await send(server.origin, `/tasks/${w.task.id}`);
      assert.equal(reply.status, 200);
      const shell = readShell(reply.body);
      // Closing the Menu leaves the single bar: the three closed controls are
      // the only reachable row, and the Location is inside the disclosure.
      assert.equal(shell.menu().disclosure.open, false, "the Menu arrives closed");
      assert.deepEqual(
        shell.locationTitles("menu"),
        ["Workspace", "Tasks", w.client.name, w.engagement.name, w.project.name],
        "the open Menu reveals Workspace, Tasks and the stored chain in order",
      );
      assert.deepEqual(
        shell.ancestry("menu"),
        [
          { label: w.client.name, href: `/clients/${w.client.id}` },
          { label: w.engagement.name, href: `/engagements/${w.engagement.id}` },
          { label: w.project.name, href: `/projects/${w.project.id}` },
        ],
        "the three links lead to the client, the engagement and the project",
      );
      // Every ancestry link is a real destination: each opens its own page.
      for (const entry of shell.ancestry("menu")) {
        const target = await send(server.origin, entry.href);
        assert.equal(target.status, 200, `${entry.href} opens the record it names`);
        const opened = readShell(target.body);
        const entryControls = opened.barControls();
        assert.equal(entryControls[0]?.name, "Menu", `${entry.href} keeps the Menu first`);
        assert.match(entryControls[1]?.name ?? "", /^DevMesh\s*Client operations$/, `${entry.href} keeps the wordmark second`);
        assert.equal(entryControls[2]?.name, "New record", `${entry.href} keeps New record third`);
        assert.ok(opened.locationTitles("menu").includes(entry.label), `${entry.href} names ${entry.label} in its Menu`);
      }
      // Home and Tasks, followed from the Menu, open their own pages with the
      // same closed Menu, wordmark and New record row above the introduction.
      const menuLinks = shell.menu().links;
      // A board is a view of Tasks, so no Kanban destination is offered, and
      // Tasks appears once with its own href.
      assert.deepEqual(
        menuLinks.filter((entry) => entry.label === "Tasks").map((entry) => entry.href),
        ["/tasks"],
        "the Menu offers Tasks once, at /tasks",
      );
      assert.ok(
        !menuLinks.some((entry) => entry.label === "Kanban"),
        "the Menu offers no Kanban destination",
      );
      for (const [label, heading] of [
        ["Home", "Workspace overview"],
        ["Tasks", "Tasks"],
      ] as const) {
        const link = menuLinks.find((entry) => entry.label === label);
        assert.ok(link !== undefined, `the Menu offers ${label}`);
        const href = link.href;
        const target = await send(server.origin, href);
        assert.equal(target.status, 200, `${href} answers a GET`);
        const opened = readShell(target.body);
        const hrefControls = opened.barControls();
        assert.equal(hrefControls[0]?.name, "Menu", `${href} carries the Menu first`);
        assert.match(hrefControls[1]?.name ?? "", /^DevMesh\s*Client operations$/, `${href} carries the wordmark second`);
        assert.equal(hrefControls[2]?.name, "New record", `${href} carries New record third`);
        assert.equal(opened.menu().disclosure.open, false, `${href}: Menu arrives closed`);
        assert.deepEqual(opened.headings(), [heading], `${href} carries the sole ${heading} title inside main`);
      }
      // The creation disclosure keeps its five ordinary destinations here too.
      assert.deepEqual(
        shell.newRecord().links.map((link) => link.href),
        ["/clients/new", "/new/task", "/new/work-item", "/new/meeting", "/new/time-entry"],
        "New record stays openable beside the Menu",
      );
    } finally {
      await server.close();
    }
  });
});
