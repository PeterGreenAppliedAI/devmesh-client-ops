/**
 * The shared Location breadcrumb on the five record detail families: each
 * linked ancestor carries the stored name and canonical detail href of its own
 * record, and where two or three distinct destinations in the chain carry
 * exactly the same stored name, each of those links names its own family so a
 * person can tell where a link opens.
 *
 * Every case runs against the registered loopback server over a temporary
 * on-disk store, reads the document through the shell reader and follows the
 * hrefs the page itself emitted.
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
import { escapeHtml } from "../src/html.ts";
import { readShell } from "./shell-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "breadcrumb-names-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(): Promise<Running> {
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

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(base: string, path: string): Promise<Reply> {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "GET", path: `${url.pathname}${url.search}`, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** One document's Location entries as a person reads them, in order. */
function locationOf(body: string, where: "masthead" | "menu") {
  return readShell(body).location(where).map((entry) => ({
    label: entry.label,
    ...(entry.href === undefined ? {} : { href: entry.href }),
  }));
}

/** The ordered linked {label, href} pairs of one presentation's ancestry. */
function ancestryOf(body: string, where: "masthead" | "menu"): [string, string][] {
  return readShell(body)
    .ancestry(where)
    .map((entry) => [entry.label, entry.href]);
}

/** Assert both Location presentations carry exactly the same ordered entries. */
function assertBothPresentations(
  body: string,
  expected: readonly ({ label: string; href?: string })[],
  where: string,
): void {
  assert.deepEqual(locationOf(body, "masthead"), expected, `${where}: the top bar's Location`);
  assert.deepEqual(locationOf(body, "menu"), expected, `${where}: the Menu's Location`);
  assert.deepEqual(
    readShell(body).locationTitles("masthead"),
    expected.map((entry) => entry.label),
    `${where}: the top bar reads its entries in order`,
  );
  assert.deepEqual(
    readShell(body).locationTitles("menu"),
    expected.map((entry) => entry.label),
    `${where}: the Menu reads its entries in order`,
  );
}

/**
 * Follow every linked ancestor of one presentation, check it answers 200 and
 * compare the page's own heading with the record the link names.
 */
async function followAncestry(
  origin: string,
  body: string,
  where: "masthead" | "menu",
  expected: readonly [string, string][],
  where2: string,
): Promise<void> {
  for (const [label, href] of expected.map(([label, target]) => [label, target] as [string, string])) {
    const reply = await send(origin, href);
    assert.equal(reply.status, 200, `${where2}: ${href} is served`);
    const heading = readShell(reply.body).headings()[0];
    // The heading is the stored name without the family qualifier the
    // breadcrumb adds; nothing else is substituted for it.
    assert.equal(
      heading,
      label.replace(/ \((client|engagement|project)\)$/, ""),
      `${where2}: ${href} names its own record`,
    );
    // The destination page carries the same shared Location shape.
    assert.deepEqual(
      readShell(reply.body).locationTitles(where)[0],
      "Workspace",
      `${where2}: ${href} keeps the Location root`,
    );
  }
}

interface Northwind {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly siblingProjectId: string;
}

/**
 * The issue's own example workspace, extended with the preceding rows so the
 * reported task-1, item-3 and meeting-8 ids are reached by ordinary store
 * operations: a task, two preceding work items and seven preceding meetings
 * are created before the work item and the meeting the issue names.
 */
async function seedNorthwind(store: Store): Promise<Northwind> {
  const client = await store.createClient({ name: "Northwind Advisory" });
  assert.equal(client.id, "client-1", "the client takes the first id");
  const engagement = await store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
  assert.equal(engagement.id, "engagement-1", "the engagement takes the first id");
  const project = await store.createProject({ engagementId: engagement.id, name: "Pricing review" });
  assert.equal(project.id, "project-1", "the project takes the first id");
  const siblingProject = await store.createProject({
    engagementId: engagement.id,
    name: "Pricing review",
  });
  assert.equal(siblingProject.id, "project-2", "a same-named sibling project takes the next id");
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Draft the quarterly plan",
    status: "open",
  });
  assert.equal(task.id, "task-1", "the task takes the first id");
  for (const title of ["Preceding decision", "Preceding blocker"]) {
    await store.createItem({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      kind: "decision",
      title,
      state: "open",
    });
  }
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    kind: "decision",
    title: "Decide on the regional split",
    state: "open",
  });
  assert.equal(item.id, "item-3", "the reported work item is the third item");
  for (let index = 0; index < 7; index += 1) {
    await store.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: `Earlier meeting ${index + 1}`,
      date: "2026-11-20",
    });
  }
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Weekly check-in",
    date: "2026-12-03",
  });
  assert.equal(meeting.id, "meeting-8", "the reported meeting is the eighth meeting");
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    siblingProjectId: siblingProject.id,
  };
}

const CHAIN: readonly ({ label: string; href: string })[] = [
  { label: "Northwind Advisory", href: "/clients/client-1" },
  { label: "Q1 growth plan", href: "/engagements/engagement-1" },
  { label: "Pricing review", href: "/projects/project-1" },
];

describe("Location: the stored names and destinations of the linked chain", () => {
  it("D1: an engagement and a project each name their own record and its parent chain", async () => {
    const server = await running();
    try {
      await seedNorthwind(server.store);
      const engagement = await send(server.origin, "/engagements/engagement-1");
      assert.equal(engagement.status, 200, "the engagement detail is served");
      assertBothPresentations(
        engagement.body,
        [
          { label: "Workspace" },
          { label: "Clients" },
          { label: "Northwind Advisory", href: "/clients/client-1" },
          { label: "Q1 growth plan", href: "/engagements/engagement-1" },
        ],
        "/engagements/engagement-1",
      );
      const project = await send(server.origin, "/projects/project-1");
      assert.equal(project.status, 200, "the project detail is served");
      assertBothPresentations(
        project.body,
        [{ label: "Workspace" }, { label: "Clients" }, ...CHAIN],
        "/projects/project-1",
      );
      // Every linked name opens the record it names, whose own heading is that
      // stored name.
      await followAncestry(server.origin, project.body, "masthead", CHAIN.map((entry) => [entry.label, entry.href]), "D1");
      await followAncestry(server.origin, project.body, "menu", CHAIN.map((entry) => [entry.label, entry.href]), "D1");
      assert.deepEqual(readShell(project.body).headings(), ["Pricing review"], "the project page's own heading");
      assert.deepEqual(readShell(engagement.body).headings(), ["Q1 growth plan"], "the engagement page's own heading");
    } finally {
      await server.close();
    }
  });

  it("D2: a task, a work item and a meeting each carry their section and the whole chain", async () => {
    const server = await running();
    try {
      await seedNorthwind(server.store);
      const cases: readonly [string, string][] = [
        ["/tasks/task-1", "Tasks"],
        ["/items/item-3", "Work items"],
        ["/meetings/meeting-8", "Meetings"],
      ];
      for (const [path, section] of cases) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, `${path} is served`);
        assertBothPresentations(
          reply.body,
          [{ label: "Workspace" }, { label: section }, ...CHAIN],
          path,
        );
        // Both presentations carry the one ordered chain, at the same targets.
        for (const where of ["masthead", "menu"] as const) {
          assert.deepEqual(
            ancestryOf(reply.body, where),
            CHAIN.map((entry) => [entry.label, entry.href]),
            `${path}: the ${where} chain in client, engagement, project order`,
          );
        }
        await followAncestry(server.origin, reply.body, "masthead", CHAIN.map((entry) => [entry.label, entry.href]), path);
        await followAncestry(server.origin, reply.body, "menu", CHAIN.map((entry) => [entry.label, entry.href]), path);
      }
    } finally {
      await server.close();
    }
  });

  it("selects the requested record, not the first record that shares its name", async () => {
    const server = await running();
    try {
      const ids = await seedNorthwind(server.store);
      // The sibling project carries the same stored name; its own detail page
      // must name that project's destination.
      const sibling = await send(server.origin, `/projects/${ids.siblingProjectId}`);
      assert.equal(sibling.status, 200, "the sibling project is served");
      assertBothPresentations(
        sibling.body,
        [
          { label: "Workspace" },
          { label: "Clients" },
          { label: "Northwind Advisory", href: "/clients/client-1" },
          { label: "Q1 growth plan", href: "/engagements/engagement-1" },
          { label: "Pricing review", href: "/projects/project-2" },
        ],
        "/projects/project-2",
      );
      // A name that matches elsewhere in the workspace does not qualify the
      // first project's chain: only the destinations in the chain itself count.
      const first = await send(server.origin, "/projects/project-1");
      assert.deepEqual(
        ancestryOf(first.body, "masthead"),
        CHAIN.map((entry) => [entry.label, entry.href]),
        "a sibling outside the chain leaves the literal names alone",
      );
    } finally {
      await server.close();
    }
  });
});

describe("Location: matching destination names inside one chain", () => {
  /** A workspace whose client, engagement and project carry the same name. */
  async function equalNames(store: Store, name: string) {
    const client = await store.createClient({ name });
    const engagement = await store.createEngagement({ clientId: client.id, name });
    const project = await store.createProject({ engagementId: engagement.id, name });
    const task = await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Draft the quarterly plan",
      status: "open",
    });
    return { client, engagement, project, task };
  }

  it("D3: qualifies each matching destination and drops the qualifier once the names differ", async () => {
    const server = await running();
    try {
      const s = await equalNames(server.store, "Northwind Advisory");
      const qualified = [
        { label: "Northwind Advisory (client)", href: "/clients/client-1" },
        { label: "Northwind Advisory (engagement)", href: "/engagements/engagement-1" },
        { label: "Northwind Advisory (project)", href: "/projects/project-1" },
      ];
      const before = await send(server.origin, `/tasks/${s.task.id}`);
      assert.equal(before.status, 200, "the task detail is served");
      assertBothPresentations(
        before.body,
        [{ label: "Workspace" }, { label: "Tasks" }, ...qualified],
        "equal names",
      );
      // The qualifier is text inside the link, so each link keeps its own href.
      for (const where of ["masthead", "menu"] as const) {
        assert.deepEqual(
          ancestryOf(before.body, where),
          qualified.map((entry) => [entry.label, entry.href]),
          `the ${where} chain names each family`,
        );
      }
      // Renaming two of the three records removes their qualifiers and leaves
      // every destination exactly as it was.
      await server.store.updateEngagement(s.engagement.id, { name: "Q1 growth plan" });
      await server.store.updateProject(s.project.id, { name: "Pricing review" });
      const after = await send(server.origin, `/tasks/${s.task.id}`);
      assert.equal(after.status, 200, "the same task is served after the rename");
      assert.deepEqual(
        ancestryOf(after.body, "masthead").map(([, href]) => href),
        ancestryOf(before.body, "masthead").map(([, href]) => href),
        "the destinations are unchanged by the rename",
      );
      assert.deepEqual(
        ancestryOf(after.body, "menu").map(([, href]) => href),
        ancestryOf(before.body, "menu").map(([, href]) => href),
        "the Menu keeps the destinations too",
      );
      assert.deepEqual(
        ancestryOf(after.body, "masthead"),
        [
          ["Northwind Advisory", "/clients/client-1"],
          ["Q1 growth plan", "/engagements/engagement-1"],
          ["Pricing review", "/projects/project-1"],
        ],
        "distinct stored names read literally",
      );
      assert.deepEqual(
        ancestryOf(after.body, "menu"),
        [
          ["Northwind Advisory", "/clients/client-1"],
          ["Q1 growth plan", "/engagements/engagement-1"],
          ["Pricing review", "/projects/project-1"],
        ],
        "both presentations agree",
      );
    } finally {
      await server.close();
    }
  });

  it("qualifies only the destinations that match, on engagement-only work", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Halcyon" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Halcyon" });
      const item = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        kind: "blocker",
        title: "Blocked today",
        state: "open",
      });
      const reply = await send(server.origin, `/items/${item.id}`);
      assert.equal(reply.status, 200, "the engagement-only work item is served");
      assertBothPresentations(
        reply.body,
        [
          { label: "Workspace" },
          { label: "Work items" },
          { label: "Halcyon (client)", href: "/clients/client-1" },
          { label: "Halcyon (engagement)", href: "/engagements/engagement-1" },
        ],
        "engagement-only work",
      );
      // No project level is invented for engagement-only work.
      assert.ok(
        !reply.body.includes("/projects/"),
        "engagement-only work links no project",
      );
    } finally {
      await server.close();
    }
  });

  it("escapes a hostile stored name once, qualifier included", async () => {
    const server = await running();
    try {
      const hostile = 'A & "B" <C>';
      const client = await server.store.createClient({ name: hostile });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: hostile });
      const project = await server.store.createProject({ engagementId: engagement.id, name: hostile });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Check the wording",
        status: "open",
      });
      const reply = await send(server.origin, `/tasks/${task.id}`);
      assert.equal(reply.status, 200, "the task detail is served");
      assert.deepEqual(
        ancestryOf(reply.body, "masthead"),
        [
          [`${hostile} (client)`, "/clients/client-1"],
          [`${hostile} (engagement)`, "/engagements/engagement-1"],
          [`${hostile} (project)`, "/projects/project-1"],
        ],
        "each link reads its stored name with its own qualifier",
      );
      // Raw HTML carries the escaped name and the qualifier text, never markup.
      assert.ok(reply.body.includes(`${escapeHtml(hostile)} (client)`), "the escaped name and the qualifier");
      assert.ok(!reply.body.includes("<C>"), "a stored name never becomes markup");
      assert.ok(!reply.body.includes("&amp;amp;"), "the name is escaped exactly once");
    } finally {
      await server.close();
    }
  });

  it("decodes an encoded route id before resolving the record", async () => {
    const server = await running();
    try {
      const s = await equalNames(server.store, "Same name");
      const reply = await send(server.origin, "/tasks/task%2D1");
      assert.equal(reply.status, 200, "an encoded id names the same record");
      assertBothPresentations(
        reply.body,
        [
          { label: "Workspace" },
          { label: "Tasks" },
          { label: "Same name (client)", href: `/clients/${s.client.id}` },
          { label: "Same name (engagement)", href: `/engagements/${s.engagement.id}` },
          { label: "Same name (project)", href: `/projects/${s.project.id}` },
        ],
        "encoded id",
      );
    } finally {
      await server.close();
    }
  });

  it("leaves other routes that carry the same chain as literal names", async () => {
    const server = await running();
    try {
      const s = await equalNames(server.store, "Same name");
      // An edit form is not a record detail route, so it keeps literal names
      // even though it carries the same known chain.
      const edit = await send(server.origin, `/tasks/${s.task.id}/edit`);
      assert.equal(edit.status, 200, "the edit form is served");
      assert.deepEqual(
        ancestryOf(edit.body, "masthead"),
        [
          ["Same name", `/clients/${s.client.id}`],
          ["Same name", `/engagements/${s.engagement.id}`],
          ["Same name", `/projects/${s.project.id}`],
        ],
        "the edit form is outside the qualified detail routes",
      );
      assert.ok(!edit.body.includes("(client)"), "no qualifier on a non-detail route");
      assert.ok(!edit.body.includes("(engagement)"), "no qualifier on a non-detail route");
    } finally {
      await server.close();
    }
  });
});
