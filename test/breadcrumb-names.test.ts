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
 * Read the ancestry a presentation actually served, compare it with the
 * expected ordered pairs, then follow each served href. Every destination must
 * answer 200 and show the raw stored name the snapshot holds for that record as
 * its own heading — never a label derived from the displayed breadcrumb text.
 */
async function followAncestry(
  origin: string,
  body: string,
  where: "masthead" | "menu",
  expected: readonly [string, string][],
  where2: string,
  names: DestinationNames,
): Promise<void> {
  const served = ancestryOf(body, where);
  assert.deepEqual(
    served,
    expected.map(([label, href]) => [label, href] as [string, string]),
    `${where2}: the ${where} chain reads its ordered labels and destinations`,
  );
  for (const [, href] of served) {
    const reply = await send(origin, href);
    assert.equal(reply.status, 200, `${where2}: ${href} is served`);
    const stored = names.get(href);
    assert.ok(stored !== undefined, `${where2}: ${href} is a destination the snapshot verified`);
    assert.equal(
      readShell(reply.body).headings()[0],
      stored,
      `${where2}: ${href} names its own stored record`,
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

/** The raw stored name each verified destination href must show as its heading. */
type DestinationNames = ReadonlyMap<string, string>;

/**
 * What the issue records for the committed fixture, read back from the store's
 * own snapshot rather than from any rendered page.
 */
interface RecordedNames {
  readonly client: string;
  readonly engagement: string;
  readonly project: string;
  readonly siblingProject: string;
}

const SEEDED_NAMES: RecordedNames = {
  client: "Northwind Advisory",
  engagement: "Q1 growth plan",
  project: "Pricing review",
  siblingProject: "Pricing review",
};

/** The collision variant: client, engagement and project share one name. */
const COLLIDING_NAMES: RecordedNames = {
  client: "Northwind Advisory",
  engagement: "Northwind Advisory",
  project: "Northwind Advisory",
  siblingProject: "Pricing review",
};

/**
 * Verify the committed fixture from store.snapshot() alone: each literal id
 * exists with its recorded name and parent id, the task, work item and meeting
 * each reference client-1, engagement-1 and project-1, and the sibling project
 * keeps its own name. Returns the verified raw names keyed by canonical href so
 * heading expectations never depend on displayed qualifiers or on the renderer.
 */
function verifyFixture(store: Store, names: RecordedNames): DestinationNames {
  const snapshot = store.snapshot();
  const client = snapshot.clients.find((record) => record.id === "client-1");
  assert.ok(client !== undefined, "client-1 is stored");
  assert.equal(client.name, names.client, "client-1 holds the recorded client name");
  const engagement = snapshot.engagements.find((record) => record.id === "engagement-1");
  assert.ok(engagement !== undefined, "engagement-1 is stored");
  assert.equal(engagement.name, names.engagement, "engagement-1 holds the recorded name");
  assert.equal(engagement.clientId, "client-1", "engagement-1 names client-1 as its parent");
  const project = snapshot.projects.find((record) => record.id === "project-1");
  assert.ok(project !== undefined, "project-1 is stored");
  assert.equal(project.name, names.project, "project-1 holds the recorded name");
  assert.equal(project.engagementId, "engagement-1", "project-1 names engagement-1 as its parent");
  const sibling = snapshot.projects.find((record) => record.id === "project-2");
  assert.ok(sibling !== undefined, "project-2 is stored");
  assert.equal(sibling.name, names.siblingProject, "project-2 keeps its own stored name");
  assert.equal(sibling.engagementId, "engagement-1", "project-2 names engagement-1 as its parent");
  const task = snapshot.tasks.find((record) => record.id === "task-1");
  assert.ok(task !== undefined, "task-1 is stored");
  assert.equal(task.clientId, "client-1", "task-1 references client-1");
  assert.equal(task.engagementId, "engagement-1", "task-1 references engagement-1");
  assert.equal(task.projectId, "project-1", "task-1 references project-1");
  const item = snapshot.items.find((record) => record.id === "item-3");
  assert.ok(item !== undefined, "item-3 is stored");
  assert.equal(item.clientId, "client-1", "item-3 references client-1");
  assert.equal(item.engagementId, "engagement-1", "item-3 references engagement-1");
  assert.equal(item.projectId, "project-1", "item-3 references project-1");
  const meeting = snapshot.meetings.find((record) => record.id === "meeting-8");
  assert.ok(meeting !== undefined, "meeting-8 is stored");
  assert.equal(meeting.clientId, "client-1", "meeting-8 references client-1");
  assert.equal(meeting.engagementId, "engagement-1", "meeting-8 references engagement-1");
  assert.equal(meeting.projectId, "project-1", "meeting-8 references project-1");
  return new Map([
    ["/clients/client-1", client.name],
    ["/engagements/engagement-1", engagement.name],
    ["/projects/project-1", project.name],
    ["/projects/project-2", sibling.name],
  ]);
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

/** The same destinations once the client, engagement and project share a name. */
const QUALIFIED_CHAIN: readonly ({ label: string; href: string })[] = [
  { label: "Northwind Advisory (client)", href: "/clients/client-1" },
  { label: "Northwind Advisory (engagement)", href: "/engagements/engagement-1" },
  { label: "Northwind Advisory (project)", href: "/projects/project-1" },
];

/** One chain's entries as the ordered label and href pairs followAncestry reads. */
function chainPairs(entries: readonly { label: string; href: string }[]): [string, string][] {
  return entries.map((entry) => [entry.label, entry.href] as [string, string]);
}

describe("Location: the stored names and destinations of the linked chain", () => {
  it("D1: an engagement and a project each name their own record and its parent chain", async () => {
    const server = await running();
    try {
      await seedNorthwind(server.store);
      const names = verifyFixture(server.store, SEEDED_NAMES);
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
      await followAncestry(server.origin, engagement.body, "masthead", chainPairs(CHAIN.slice(0, 2)), "D1 engagement", names);
      await followAncestry(server.origin, engagement.body, "menu", chainPairs(CHAIN.slice(0, 2)), "D1 engagement", names);
      await followAncestry(server.origin, project.body, "masthead", chainPairs(CHAIN), "D1 project", names);
      await followAncestry(server.origin, project.body, "menu", chainPairs(CHAIN), "D1 project", names);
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
      const names = verifyFixture(server.store, SEEDED_NAMES);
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
            chainPairs(CHAIN),
            `${path}: the ${where} chain in client, engagement, project order`,
          );
        }
        await followAncestry(server.origin, reply.body, "masthead", chainPairs(CHAIN), path, names);
        await followAncestry(server.origin, reply.body, "menu", chainPairs(CHAIN), path, names);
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
        chainPairs(CHAIN),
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

  it("D3 seeded: renames the engagement and project to the client name and follows every renamed link", async () => {
    const server = await running();
    try {
      const ids = await seedNorthwind(server.store);
      const before = verifyFixture(server.store, SEEDED_NAMES);
      assert.equal(before.get("/clients/client-1"), "Northwind Advisory", "the client starts distinct");
      assert.equal(before.get("/engagements/engagement-1"), "Q1 growth plan", "the engagement starts distinct");
      assert.equal(before.get("/projects/project-1"), "Pricing review", "the project starts distinct");
      // Rename the engagement and the project to the client's own name through
      // the store; ids and parent references stay as they were.
      await server.store.updateEngagement(ids.engagementId, { name: "Northwind Advisory" });
      await server.store.updateProject(ids.projectId, { name: "Northwind Advisory" });
      const renamed = verifyFixture(server.store, COLLIDING_NAMES);
      assert.equal(renamed.get("/clients/client-1"), "Northwind Advisory", "the client keeps its name");
      assert.equal(renamed.get("/engagements/engagement-1"), "Northwind Advisory", "the engagement took the shared name");
      assert.equal(renamed.get("/projects/project-1"), "Northwind Advisory", "the project took the shared name");
      assert.equal(renamed.get("/projects/project-2"), "Pricing review", "the sibling project is unchanged");
      const cases: readonly [string, readonly string[], readonly ({ label: string; href: string })[]][] = [
        ["/engagements/engagement-1", ["Workspace", "Clients"], QUALIFIED_CHAIN.slice(0, 2)],
        ["/projects/project-1", ["Workspace", "Clients"], QUALIFIED_CHAIN],
        ["/tasks/task-1", ["Workspace", "Tasks"], QUALIFIED_CHAIN],
        ["/items/item-3", ["Workspace", "Work items"], QUALIFIED_CHAIN],
        ["/meetings/meeting-8", ["Workspace", "Meetings"], QUALIFIED_CHAIN],
      ];
      for (const [path, prefix, chain] of cases) {
        const reply = await send(server.origin, path);
        assert.equal(reply.status, 200, `${path} is served after the rename`);
        assertBothPresentations(
          reply.body,
          [...prefix.map((label) => ({ label })), ...chain],
          `${path} (renamed)`,
        );
        for (const where of ["masthead", "menu"] as const) {
          await followAncestry(server.origin, reply.body, where, chainPairs(chain), `${path} (renamed)`, renamed);
        }
      }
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
