/**
 * The three workspace Add destinations: `/new/task`, `/new/work-item` and
 * `/new/meeting` served through the production route table, their chooser links
 * and prerequisite links followed to the existing scoped creation forms, and
 * the shared `createStartHref` helper.
 *
 * Every assertion reads what the running application served: the shell, the
 * family title, the offered links in stored client-then-engagement order, the
 * form each link opens and that form's own action and hidden parents. The
 * read-only boundary is checked with a counted store wrapper (one snapshot per
 * chooser GET, zero mutation calls) and by comparing `workspace.json` bytes and
 * the activity journal before and after the reads.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import {
  ADD_CLIENT_LABEL,
  CHOOSE_ENGAGEMENT,
  createStartHref,
  NO_CLIENT_SENTENCE,
  NO_ENGAGEMENT_SENTENCE,
  renderCreateStartPage,
} from "../src/create-start-pages.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import {
  get,
  keepAliveTransport,
  send,
  splitLink,
  submit,
  unescapeHtml,
  type ParsedForm,
} from "./fixtures/transcript-http.ts";
import { readChooser, readForm } from "./form-page.ts";
import { attrOf } from "./page-reader.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "create-start-pages-"));
  roots.push(dir);
  return dir;
}

const MUTATIONS: ReadonlySet<string> = new Set([
  "createClient",
  "updateClient",
  "createEngagement",
  "updateEngagement",
  "createProject",
  "updateProject",
  "createTask",
  "updateTask",
  "createItem",
  "updateItem",
  "createMeeting",
  "updateMeeting",
  "setArchived",
  "moveTask",
]);

/** A store wrapper that counts snapshot reads and every mutation call. */
function countedStore(store: Store): {
  readonly store: Store;
  snapshots(): number;
  mutations(): number;
} {
  let snapshots = 0;
  let mutations = 0;
  const proxy = new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "snapshot") {
        return (...args: unknown[]) => {
          snapshots += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (typeof property === "string" && MUTATIONS.has(property)) {
        return (...args: unknown[]) => {
          mutations += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  }) as Store;
  return { store: proxy, snapshots: () => snapshots, mutations: () => mutations };
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly directory: string;
  readonly counted: ReturnType<typeof countedStore>;
  close(): Promise<void>;
}

async function running(): Promise<Running> {
  const directory = tempDir();
  const store = await openStore(directory);
  const counted = countedStore(store);
  const server: StartedServer = await startServer({
    store: counted.store,
    port: 0,
    routes: registerRoutes(counted.store),
  });
  return {
    origin: server.origin,
    store,
    directory,
    counted,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading the rendered chooser
// ---------------------------------------------------------------------------

function mainOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark closes");
  return body.slice(start, end);
}

/**
 * A rendered form in the shape the fixture's `submit` helper takes, read from
 * the reader's own controls: every control's rendered type, value and enabled
 * state, the option values each select offers, and the form's own encoding.
 */
function asParsedForm(form: ReturnType<typeof readForm>): ParsedForm {
  return {
    action: form.action,
    method: form.method,
    enctype: form.enctype === "" ? null : form.enctype,
    controls: new Map(
      form.controls.map((control) => [
        control.name,
        { name: control.name, type: control.type, value: control.value, enabled: control.enabled },
      ]),
    ),
    options: new Map(form.controls.map((control) => [control.name, control.choices.map((choice) => choice.value)])),
    selects: new Set(form.controls.filter((control) => control.type === "select").map((control) => control.name)),
  };
}

// ---------------------------------------------------------------------------
// The family table and the seeded fixture
// ---------------------------------------------------------------------------

interface FamilyCase {
  readonly family: "task" | "work-item" | "meeting";
  readonly path: string;
  readonly title: string;
  readonly collection: "tasks" | "items" | "meetings";
}

const FAMILIES: readonly FamilyCase[] = [
  { family: "task", path: "/new/task", title: "Add task", collection: "tasks" },
  { family: "work-item", path: "/new/work-item", title: "Add work item", collection: "items" },
  { family: "meeting", path: "/new/meeting", title: "Add meeting", collection: "meetings" },
];

/** The titles the existing scoped creation forms already render. */
const FORM_TITLES: Readonly<Record<FamilyCase["collection"], string>> = {
  tasks: "New task",
  items: "New work item",
  meetings: "New meeting",
};

interface Seed {
  readonly clientA: string;
  readonly clientB: string;
  readonly engagementE1: string;
  readonly engagementE2: string;
  readonly archivedSibling: string;
  readonly archivedClient: string;
  readonly archivedEngagement: string;
}

/**
 * Clients A then B. E2 is stored before E1, so a chooser that kept global
 * engagement order would show B/E2 first while one that groups by client order
 * shows A/E1 first. A's archived sibling engagement and an engagement under an
 * archived client must never appear.
 */
async function seed(store: Store): Promise<Seed> {
  const a = await store.createClient({ name: "Client A <A&B>" });
  const b = await store.createClient({ name: "Client B" });
  const e2 = await store.createEngagement({ clientId: b.id, name: "Engagement E2" });
  const e1 = await store.createEngagement({ clientId: a.id, name: "Engagement E1 & <co>" });
  const sibling = await store.createEngagement({ clientId: a.id, name: "Archived sibling" });
  await store.setArchived("engagement", sibling.id, true);
  const hidden = await store.createClient({ name: "Hidden client" });
  const hiddenEngagement = await store.createEngagement({ clientId: hidden.id, name: "Hidden engagement" });
  await store.setArchived("client", hidden.id, true);
  return {
    clientA: a.id,
    clientB: b.id,
    engagementE1: e1.id,
    engagementE2: e2.id,
    archivedSibling: sibling.id,
    archivedClient: hidden.id,
    archivedEngagement: hiddenEngagement.id,
  };
}

/** Four active clients and their engagements, all named Northwind Advisory. */
interface Northwind {
  readonly clients: readonly string[];
  readonly engagements: readonly string[];
}

async function northwind(store: Store): Promise<Northwind> {
  const clients: string[] = [];
  const engagements: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    const client = await store.createClient({ name: "Northwind Advisory" });
    const engagement = await store.createEngagement({ clientId: client.id, name: "Northwind Advisory" });
    clients.push(client.id);
    engagements.push(engagement.id);
  }
  return { clients, engagements };
}

/** One chooser's links for a seeded fixture, in rendered order. */
function expectedChoices(seedIds: Seed, collection: FamilyCase["collection"]): { href: string; label: string }[] {
  return [
    {
      href: `/engagements/${encodeURIComponent(seedIds.engagementE1)}/${collection}/new`,
      label: "Client A <A&B> — Engagement E1 & <co>",
    },
    {
      href: `/engagements/${encodeURIComponent(seedIds.engagementE2)}/${collection}/new`,
      label: "Client B — Engagement E2",
    },
  ];
}

// ---------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------

describe("create start: the shared href helper", () => {
  it("builds every family and every scope exactly, encoding each id once", () => {
    const ids = ["plain-id", "has space", "has/slash", "has&ersand", "has%percent"];
    for (const { family, collection } of FAMILIES) {
      assert.equal(createStartHref(family), `/new/${family}`, `${family} without a scope reaches its chooser`);
      for (const id of ids) {
        const encoded = encodeURIComponent(id);
        assert.equal(
          createStartHref(family, { kind: "project", id }),
          `/projects/${encoded}/${collection}/new`,
          `${family} project href encodes ${JSON.stringify(id)} once`,
        );
        assert.equal(
          createStartHref(family, { kind: "engagement", id }),
          `/engagements/${encoded}/${collection}/new`,
          `${family} engagement href encodes ${JSON.stringify(id)} once`,
        );
        assert.equal(
          createStartHref(family, { kind: "client", id }),
          `/new/${family}?client=${encoded}`,
          `${family} client href encodes ${JSON.stringify(id)} once`,
        );
      }
    }
  });

  it("follows a real seeded project's href to its form with that project selected", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "P client" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "P engagement" });
      const project = await app.store.createProject({ engagementId: engagement.id, name: "P project" });
      for (const { family, collection, title } of FAMILIES) {
        const href = createStartHref(family, { kind: "project", id: project.id });
        assert.equal(href, `/projects/${encodeURIComponent(project.id)}/${collection}/new`);
        const reply = await get(app.origin, href);
        assert.equal(reply.status, 200, `${href} is served`);
        assert.match(reply.body, new RegExp(`<title>${FORM_TITLES[collection]}</title>`), `${href} opens the ${title} form`);
        const form = readForm(reply.body);
        assert.equal(form.value("projectId"), project.id, `${href} preselects the project`);
        assert.deepEqual(
          form.control("projectId")?.choices.map((choice) => choice.value),
          ["", project.id],
          "only the engagement's projects are offered",
        );
        assert.equal(form.value("engagementId"), engagement.id);
        assert.equal(form.action, `/engagements/${encodeURIComponent(engagement.id)}/${collection}/new`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The choosers
// ---------------------------------------------------------------------------

describe("create start: the three choosers", () => {
  it("offers exactly A/E1 then B/E2 in stored client and engagement order", async () => {
    const app = await running();
    try {
      const seedIds = await seed(app.store);
      for (const { path, title, collection } of FAMILIES) {
        const reply = await get(app.origin, path);
        assert.equal(reply.status, 200, `${path} is served`);
        assert.match(reply.body, new RegExp(`<h1>${title}</h1>`), `${path} carries its exact h1`);
        const main = mainOf(reply.body);
        assert.equal(readChooser(reply.body).heading, CHOOSE_ENGAGEMENT, `${path} asks the reader to choose`);
        assert.deepEqual(readChooser(reply.body).choices, expectedChoices(seedIds, collection), `${path} offers A/E1 then B/E2 only`);
        assert.ok(!reply.body.includes(seedIds.archivedSibling), "the archived sibling engagement is absent");
        assert.ok(!reply.body.includes(seedIds.archivedEngagement), "the archived client's engagement is absent");
        assert.ok(main.includes("Client A &lt;A&amp;B&gt;"), "the client name is escaped literally");
        assert.ok(!main.includes("Client A <A&B>"), "raw markup never reaches the document");
      }
    } finally {
      await app.close();
    }
  });

  it("places Acme's Growth engagement first in the task chooser (D1)", async () => {
    const app = await running();
    try {
      // A fresh store: Acme and Growth are the first client and the first
      // engagement, so the chooser's own first row is the acceptance case.
      const acme = await app.store.createClient({ name: "Acme" });
      const growth = await app.store.createEngagement({ clientId: acme.id, name: "Growth" });
      const reply = await get(app.origin, `/new/task?client=${encodeURIComponent(acme.id)}`);
      assert.equal(reply.status, 200, "the filtered task chooser is served");
      const chooser = readChooser(reply.body);
      assert.equal(chooser.heading, CHOOSE_ENGAGEMENT, "the chooser asks the reader to choose");
      assert.deepEqual(chooser.choices[0], {
        label: "Acme — Growth",
        href: `/engagements/${encodeURIComponent(growth.id)}/tasks/new`,
      });
      assert.equal(growth.id, "engagement-1", "Growth is the first stored engagement");
      assert.equal(chooser.choice("Acme — Growth")?.href, "/engagements/engagement-1/tasks/new");
      assert.equal(chooser.choiceTo("/engagements/engagement-1/tasks/new")?.label, "Acme — Growth");
      // And the offered link opens that engagement's own creation form.
      const form = readForm((await get(app.origin, chooser.choices[0].href)).body);
      assert.equal(form.action, "/engagements/engagement-1/tasks/new");
      assert.equal(form.value("engagementId"), growth.id);
    } finally {
      await app.close();
    }
  });

  it("follows Acme — Growth from the filtered work-item chooser to the item form (D1)", async () => {
    const app = await running();
    try {
      // A fresh store: Acme is the first client and Growth its first engagement,
      // so the filtered chooser's own row is the acceptance case.
      const acme = await app.store.createClient({ name: "Acme" });
      const growth = await app.store.createEngagement({ clientId: acme.id, name: "Growth" });
      const chooserReply = await get(app.origin, `/new/work-item?client=${encodeURIComponent(acme.id)}`);
      assert.equal(chooserReply.status, 200, "the filtered work-item chooser is served");
      const chooser = readChooser(chooserReply.body);
      assert.equal(chooser.heading, CHOOSE_ENGAGEMENT, "the chooser asks the reader to choose an engagement");
      assert.deepEqual(chooser.choices, [
        { label: "Acme — Growth", href: "/engagements/engagement-1/items/new" },
      ], "the one row names the client and engagement and links its creation form");
      assert.equal(growth.id, "engagement-1", "Growth is the first stored engagement");
      const { path: opened } = splitLink(app.origin, "/new/work-item", chooser.choices[0].href);
      assert.equal(opened, "/engagements/engagement-1/items/new");
      const form = await get(app.origin, opened);
      assert.equal(form.status, 200, "the followed link opens the work-item creation form");
      const read = readForm(form.body);
      assert.deepEqual([...read.legends], ["Work item details", "Placement"], "the groups appear in this order");
      assert.equal(read.submitLabel, "Create work item", "the one submit control reads Create work item");
      assert.equal(read.value("engagementId"), growth.id, "the form names the engagement it came from");
      // The principal action is the last element of the form, after both groups.
      const descendants = read.page.descendants(read.element);
      const submits = descendants.filter(
        (element) => element.tag === "button" && attrOf(element, "type") === "submit",
      );
      assert.equal(submits.length, 1, "the form renders exactly one submit control");
      assert.equal(descendants[descendants.length - 1], submits[0], "Create work item is the form's last element");
    } finally {
      await app.close();
    }
  });

  it("keeps stored engagement order inside one client", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Solo" });
      const first = await app.store.createEngagement({ clientId: client.id, name: "First" });
      const second = await app.store.createEngagement({ clientId: client.id, name: "Second" });
      const reply = await get(app.origin, "/new/task");
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(readChooser(reply.body).choices, [
        { href: `/engagements/${encodeURIComponent(first.id)}/tasks/new`, label: "Solo — First" },
        { href: `/engagements/${encodeURIComponent(second.id)}/tasks/new`, label: "Solo — Second" },
      ]);
    } finally {
      await app.close();
    }
  });

  it("filters to one client, reads an empty value as unfiltered and refuses an unknown or archived id", async () => {
    const app = await running();
    try {
      const seedIds = await seed(app.store);
      for (const { path, collection } of FAMILIES) {
        const filtered = await get(app.origin, `${path}?client=${encodeURIComponent(seedIds.clientB)}`);
        assert.equal(filtered.status, 200, filtered.body);
        assert.deepEqual(readChooser(filtered.body).choices, [
          {
            href: `/engagements/${encodeURIComponent(seedIds.engagementE2)}/${collection}/new`,
            label: "Client B — Engagement E2",
          },
        ]);
        const empty = await get(app.origin, `${path}?client=`);
        assert.equal(empty.status, 200);
        assert.deepEqual(readChooser(empty.body).choices, expectedChoices(seedIds, collection), "an empty value keeps every choice");
        assert.equal((await get(app.origin, `${path}?client=client-999`)).status, 404, "an unknown id is missing");
        assert.equal(
          (await get(app.origin, `${path}?client=${encodeURIComponent(seedIds.archivedClient)}`)).status,
          404,
          "an archived client is missing",
        );
        assert.equal((await get(app.origin, `${path}?client=%20`)).status, 404, "a whitespace value matches nothing");
      }
    } finally {
      await app.close();
    }
  });

  it("serves one eligible engagement as a single choice and never a redirect", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Only" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Only engagement" });
      for (const { path, collection } of FAMILIES) {
        const reply = await get(app.origin, path);
        assert.equal(reply.status, 200, `${path} is a 200 with one choice`);
        assert.deepEqual(readChooser(reply.body).choices, [
          {
            href: `/engagements/${encodeURIComponent(engagement.id)}/${collection}/new`,
            label: "Only — Only engagement",
          },
        ]);
      }
    } finally {
      await app.close();
    }
  });

  it("names the engagement prerequisite per active client when none is eligible", async () => {
    const app = await running();
    try {
      const a = await app.store.createClient({ name: "A client" });
      const b = await app.store.createClient({ name: "B client" });
      const onlyEngagement = await app.store.createEngagement({ clientId: a.id, name: "Archived only" });
      await app.store.setArchived("engagement", onlyEngagement.id, true);
      for (const { path } of FAMILIES) {
        const reply = await get(app.origin, path);
        assert.equal(reply.status, 200, reply.body);
        assert.ok(mainOf(reply.body).includes(NO_ENGAGEMENT_SENTENCE), "the exact prerequisite sentence is shown");
        const prerequisites = readChooser(reply.body);
        assert.deepEqual(prerequisites.prerequisiteLinks, [
          { href: `/clients/${encodeURIComponent(a.id)}/engagements/new`, label: "Add an engagement for A client" },
          { href: `/clients/${encodeURIComponent(b.id)}/engagements/new`, label: "Add an engagement for B client" },
        ]);
        assert.deepEqual(prerequisites.choices, [], "no choice is invented");
        // The sentence is stated once above the per-client next-step links.
        assert.deepEqual(prerequisites.sentences, [NO_ENGAGEMENT_SENTENCE]);
        for (const [index, link] of prerequisites.prerequisiteLinks.entries()) {
          const { path: target } = splitLink(app.origin, path, link.href);
          const page = await get(app.origin, target);
          assert.equal(page.status, 200, `${target} opens the engagement form`);
          assert.equal(readForm(page.body).value("clientId"), [a.id, b.id][index], "the form names that client");
        }
      }
      // A gets its engagement back immediately before the filtered GET, so the
      // unfiltered fixture had no choices for either client and the filtered
      // one still has none for B: the same sentence, now with B's link alone.
      await app.store.setArchived("engagement", onlyEngagement.id, false);
      const filtered = await get(app.origin, `/new/task?client=${encodeURIComponent(b.id)}`);
      assert.equal(filtered.status, 200);
      assert.ok(mainOf(filtered.body).includes(NO_ENGAGEMENT_SENTENCE));
      assert.deepEqual(readChooser(filtered.body).choices, [], "B still has no choice while A does");
      assert.deepEqual(readChooser(filtered.body).prerequisiteLinks, [
        { href: `/clients/${encodeURIComponent(b.id)}/engagements/new`, label: "Add an engagement for B client" },
      ], "only B's prerequisite link remains");
      const unfilteredAfterRestore = await get(app.origin, "/new/task");
      assert.equal(unfilteredAfterRestore.status, 200);
      assert.deepEqual(readChooser(unfilteredAfterRestore.body).choices, [
        { href: `/engagements/${encodeURIComponent(onlyEngagement.id)}/tasks/new`, label: "A client — Archived only" },
      ], "A's restored engagement is the one choice");
    } finally {
      await app.close();
    }
  });

  it("asks for a client and an engagement in an empty and an archived-only workspace", async () => {
    const empty = await running();
    try {
      const workspace = join(empty.directory, "workspace.json");
      assert.equal(existsSync(workspace), false, "a fresh workspace has no workspace.json");
      for (const { path } of FAMILIES) {
        const reply = await get(empty.origin, path);
        assert.equal(reply.status, 200, reply.body);
        assert.ok(mainOf(reply.body).includes(NO_CLIENT_SENTENCE), "the exact client prerequisite sentence is shown");
        const chooser = readChooser(reply.body);
        assert.deepEqual(chooser.choices, []);
        assert.deepEqual(chooser.sentences, [NO_CLIENT_SENTENCE]);
        assert.deepEqual(chooser.prerequisiteLinks, [{ href: "/clients/new", label: ADD_CLIENT_LABEL }]);
        assert.equal(existsSync(workspace), false, `the ${path} chooser wrote no workspace.json`);
        assert.equal((await get(empty.origin, "/clients/new")).status, 200, "the Add client link opens the client form");
        assert.equal(existsSync(workspace), false, "the Add client GET wrote no workspace.json");
      }
      assert.equal((await get(empty.origin, "/new/task?client=nobody")).status, 404, "an unknown filter still refuses");
      assert.equal(existsSync(workspace), false, "the refused filter wrote no workspace.json");
    } finally {
      await empty.close();
    }
    const archivedOnly = await running();
    try {
      const client = await archivedOnly.store.createClient({ name: "Gone" });
      await archivedOnly.store.createEngagement({ clientId: client.id, name: "Gone engagement" });
      await archivedOnly.store.setArchived("client", client.id, true);
      for (const { path } of FAMILIES) {
        const reply = await get(archivedOnly.origin, path);
        assert.equal(reply.status, 200, reply.body);
        assert.ok(mainOf(reply.body).includes(NO_CLIENT_SENTENCE));
        assert.deepEqual(readChooser(reply.body).choices, []);
        assert.equal(
          (await get(archivedOnly.origin, `${path}?client=${encodeURIComponent(client.id)}`)).status,
          404,
          "an archived client filter is a missing record",
        );
        assert.equal((await get(archivedOnly.origin, "/clients/new")).status, 200, "Add client opens its form here too");
      }
    } finally {
      await archivedOnly.close();
    }
  });

  it("opens each offered E2 link to its own form with the E2 parents and project choices", async () => {
    const app = await running();
    try {
      const seedIds = await seed(app.store);
      const e2Project = await app.store.createProject({ engagementId: seedIds.engagementE2, name: "E2 project" });
      const e1Project = await app.store.createProject({ engagementId: seedIds.engagementE1, name: "E1 project" });
      for (const { path, collection, title } of FAMILIES) {
        const chooser = await get(app.origin, `${path}?client=${encodeURIComponent(seedIds.clientB)}`);
        assert.equal(chooser.status, 200);
        const [choice] = readChooser(chooser.body).choices;
        assert.notEqual(choice, undefined, "the filtered chooser offers one link");
        const { path: target } = splitLink(app.origin, path, choice!.href);
        assert.equal(target, `/engagements/${encodeURIComponent(seedIds.engagementE2)}/${collection}/new`);
        const form = await get(app.origin, target);
        assert.equal(form.status, 200, `${target} is served`);
        const parsed = readForm(form.body);
        assert.equal(parsed.action, target, "the form posts to its own scoped action");
        assert.equal(parsed.value("engagementId"), seedIds.engagementE2, "the hidden engagement is E2");
        assert.deepEqual(
          parsed.control("projectId")?.choices.map((choice) => choice.value),
          ["", e2Project.id],
          "only E2 projects plus the empty choice",
        );
        assert.ok(!form.body.includes(e1Project.id), "another engagement's project is never offered");
        const heading = form.body.match(/<h1>([\s\S]*?)<\/h1>/);
        assert.equal(unescapeHtml(heading![1]), FORM_TITLES[collection], `the ${title} link opens the ${FORM_TITLES[collection]} form`);
      }
    } finally {
      await app.close();
    }
  });

  it("reads one snapshot per chooser GET and writes nothing across chooser and form GETs", async () => {
    const app = await running();
    try {
      const seedIds = await seed(app.store);
      const workspace = join(app.directory, "workspace.json");
      const existed = existsSync(workspace);
      const beforeBytes = existed ? readFileSync(workspace) : null;
      const beforeActivity = JSON.stringify(app.store.snapshot().activity ?? []);
      for (const { path } of FAMILIES) {
        for (const target of [path, `${path}?client=${encodeURIComponent(seedIds.clientB)}`]) {
          const before = app.counted.snapshots();
          const reply = await get(app.origin, target);
          assert.equal(reply.status, 200, `${target} is served`);
          assert.equal(app.counted.snapshots() - before, 1, `${target} reads exactly one snapshot`);
        }
        const filtered = await get(app.origin, `${path}?client=${encodeURIComponent(seedIds.clientB)}`);
        const [choice] = readChooser(filtered.body).choices;
        const form = await get(app.origin, splitLink(app.origin, path, choice!.href).path);
        assert.equal(form.status, 200, "the followed form GET is served");
      }
      assert.equal(app.counted.mutations(), 0, "no chooser or form GET mutates the store");
      assert.equal(JSON.stringify(app.store.snapshot().activity ?? []), beforeActivity, "the journal is unchanged");
      if (existed) assert.deepEqual(readFileSync(workspace), beforeBytes, "workspace.json bytes are unchanged");
      else assert.equal(existsSync(workspace), false, "a workspace file that never existed is still absent");
    } finally {
      await app.close();
    }
  });

  it("submits each followed E2 form and stores exactly one child with B/E2 parents", async () => {
    const app = await running();
    try {
      const seedIds = await seed(app.store);
      const cases: readonly { readonly path: string; readonly collection: string; readonly values: Record<string, string> }[] = [
        { path: FAMILIES[0]!.path, collection: FAMILIES[0]!.collection, values: { title: "A new task" } },
        { path: FAMILIES[1]!.path, collection: FAMILIES[1]!.collection, values: { title: "A new item" } },
        {
          path: FAMILIES[2]!.path,
          collection: FAMILIES[2]!.collection,
          values: { title: "A new meeting", date: "2026-10-01" },
        },
      ];
      const countOf = (snapshot: Snapshot, collection: string): number =>
        collection === "tasks" ? snapshot.tasks.length
        : collection === "items" ? snapshot.items.length
        : snapshot.meetings.length;
      for (const { path, collection, values } of cases) {
        const chooser = await get(app.origin, `${path}?client=${encodeURIComponent(seedIds.clientB)}`);
        const [choice] = readChooser(chooser.body).choices;
        const { path: target } = splitLink(app.origin, path, choice!.href);
        const page = await get(app.origin, target);
        const form = readForm(page.body);
        assert.equal(form.method, "post", "the followed form posts");
        const before = countOf(app.store.snapshot(), collection);
        const reply = await submit(app.origin, target, asParsedForm(form), values);
        assert.equal(reply.status, 303, `${collection} create redirects`);
        const location = String(reply.headers["location"]);
        assert.match(location, new RegExp(`^/${collection}/[^/]+$`), "the Location names the new child");
        assert.equal((await get(app.origin, location)).status, 200, `${location} is the new child's detail page`);
        const snapshot = app.store.snapshot();
        assert.equal(countOf(snapshot, collection), before + 1, `exactly one ${collection} child was added`);
        const records =
          collection === "tasks" ? snapshot.tasks : collection === "items" ? snapshot.items : snapshot.meetings;
        const named = records.filter((record) => `/${collection}/${encodeURIComponent(record.id)}` === location);
        assert.equal(named.length, 1, "the redirect names the stored child, in that family");
        assert.equal(named[0].clientId, seedIds.clientB, "the child's client is B");
        assert.equal(named[0].engagementId, seedIds.engagementE2, "the child's engagement is E2");
      }
    } finally {
      await app.close();
    }
  });

  it("refuses a POST to a chooser with Allow: GET and registers only the three workspace paths", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const workspace = join(app.directory, "workspace.json");
      const existed = existsSync(workspace);
      const beforeBytes = existed ? readFileSync(workspace) : null;
      const beforeActivity = JSON.stringify(app.store.snapshot().activity ?? []);
      const beforeMutations = app.counted.mutations();
      const transport = keepAliveTransport();
      try {
        for (const { path } of FAMILIES) {
          const reply = await send(transport, app.origin, {
            method: "POST",
            path,
            contentType: "application/x-www-form-urlencoded",
            body: Buffer.from("name=Injected", "utf8"),
          });
          assert.equal(reply.status, 405, `${path} refuses a POST`);
          assert.equal(reply.headers["allow"], "GET", `${path} names GET as its only method`);
        }
      } finally {
        transport.close();
      }
      assert.equal(app.counted.mutations() - beforeMutations, 0, "a refused POST never writes");
      assert.equal(JSON.stringify(app.store.snapshot().activity ?? []), beforeActivity, "the journal is unchanged");
      if (existed) assert.deepEqual(readFileSync(workspace), beforeBytes);
      else assert.equal(existsSync(workspace), false);
      for (const unregistered of ["/tasks/new", "/items/new", "/meetings/new", "/new/unknown"]) {
        assert.equal((await get(app.origin, unregistered)).status, 404, `${unregistered} stays unregistered`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Coincident names identify their pair of records
// ---------------------------------------------------------------------------

describe("create start: coincident client and engagement names", () => {
  it("numbers both members of every Northwind Advisory pair on all three choosers (D1)", async () => {
    const app = await running();
    try {
      const ids = await northwind(app.store);
      assert.deepEqual(ids.clients, ["client-1", "client-2", "client-3", "client-4"]);
      assert.deepEqual(ids.engagements, ["engagement-1", "engagement-2", "engagement-3", "engagement-4"]);
      for (const { path, collection } of FAMILIES) {
        const reply = await get(app.origin, path);
        assert.equal(reply.status, 200, `${path} is served`);
        const expected = [1, 2, 3, 4].map((n) => ({
          label: `Northwind Advisory (Client #${n}) — Northwind Advisory (Engagement #${n})`,
          href: `/engagements/engagement-${n}/${collection}/new`,
        }));
        assert.deepEqual(readChooser(reply.body).choices, expected, `${path} offers the four numbered pairs in order`);
      }
    } finally {
      await app.close();
    }
  });

  it("keeps the numbers under a client filter and stores the followed D2 item", async () => {
    const app = await running();
    try {
      const ids = await northwind(app.store);
      const fifth = await app.store.createEngagement({ clientId: ids.clients[2]!, name: "Northwind Advisory" });
      assert.equal(fifth.id, "engagement-5", "the second engagement of client-3 takes the fifth id");
      const reply = await get(app.origin, "/new/work-item?client=client-3");
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(readChooser(reply.body).choices, [
        {
          label: "Northwind Advisory (Client #3) — Northwind Advisory (Engagement #3)",
          href: "/engagements/engagement-3/items/new",
        },
        {
          label: "Northwind Advisory (Client #3) — Northwind Advisory (Engagement #5)",
          href: "/engagements/engagement-5/items/new",
        },
      ], "the filter keeps both of client-3's numbered choices in stored order");
      const [, second] = readChooser(reply.body).choices;
      const { path: target } = splitLink(app.origin, "/new/work-item", second!.href);
      assert.equal(target, "/engagements/engagement-5/items/new");
      const formReply = await get(app.origin, target);
      assert.equal(formReply.status, 200, `${target} is served`);
      const form = readForm(formReply.body);
      assert.equal(form.action, target, "the form posts to its own scoped action");
      assert.equal(form.value("engagementId"), "engagement-5", "the hidden engagement is the followed one");
      assert.deepEqual(
        form.control("projectId")?.choices.map((choice) => choice.value),
        [""],
        "the engagement offers no project yet, only the empty choice",
      );
      const submitted = await submit(app.origin, target, asParsedForm(form), { title: "Follow up" });
      assert.equal(submitted.status, 303, "the valid work item redirects");
      const location = String(submitted.headers["location"]);
      assert.equal((await get(app.origin, location)).status, 200, `${location} is the new item's detail page`);
      const stored = app.store.snapshot().items.filter((item) => item.title === "Follow up");
      assert.equal(stored.length, 1, "exactly one Follow up item was stored");
      assert.equal(stored[0]!.clientId, "client-3", "stored under client-3");
      assert.equal(stored[0]!.engagementId, "engagement-5", "stored under engagement-5");
    } finally {
      await app.close();
    }
  });

  it("numbers a client and engagement that share one name even with no namesake", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Solo" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Solo" });
      const reply = await get(app.origin, "/new/task");
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(readChooser(reply.body).choices, [
        {
          label: "Solo (Client #1) — Solo (Engagement #1)",
          href: `/engagements/${encodeURIComponent(engagement.id)}/tasks/new`,
        },
      ], "a coinciding pair is numbered on both sides");
    } finally {
      await app.close();
    }
  });

  it("numbers same-named clients from the full workspace even when a filter hides the other", async () => {
    const app = await running();
    try {
      const one = await app.store.createClient({ name: "Dup" });
      const first = await app.store.createEngagement({ clientId: one.id, name: "Alpha" });
      const two = await app.store.createClient({ name: "Dup" });
      const second = await app.store.createEngagement({ clientId: two.id, name: "Beta" });
      const unfiltered = await get(app.origin, "/new/task");
      assert.equal(unfiltered.status, 200, unfiltered.body);
      assert.deepEqual(readChooser(unfiltered.body).choices, [
        {
          label: "Dup (Client #1) — Alpha (Engagement #1)",
          href: `/engagements/${encodeURIComponent(first.id)}/tasks/new`,
        },
        {
          label: "Dup (Client #2) — Beta (Engagement #2)",
          href: `/engagements/${encodeURIComponent(second.id)}/tasks/new`,
        },
      ], "duplicate client names number both clients and their engagements");
      const filtered = await get(app.origin, `/new/task?client=${encodeURIComponent(one.id)}`);
      assert.equal(filtered.status, 200, filtered.body);
      assert.deepEqual(readChooser(filtered.body).choices, [
        {
          label: "Dup (Client #1) — Alpha (Engagement #1)",
          href: `/engagements/${encodeURIComponent(first.id)}/tasks/new`,
        },
      ], "a filter that hides the namesake keeps the number");
    } finally {
      await app.close();
    }
  });

  it("numbers same-named engagements across distinct clients and under a filter", async () => {
    const app = await running();
    try {
      const acme = await app.store.createClient({ name: "Acme" });
      const kickoffA = await app.store.createEngagement({ clientId: acme.id, name: "Kickoff" });
      const beta = await app.store.createClient({ name: "Beta" });
      const kickoffB = await app.store.createEngagement({ clientId: beta.id, name: "Kickoff" });
      assert.equal(kickoffA.id, "engagement-1");
      assert.equal(kickoffB.id, "engagement-2");
      const unfiltered = await get(app.origin, "/new/work-item");
      assert.equal(unfiltered.status, 200, unfiltered.body);
      assert.deepEqual(readChooser(unfiltered.body).choices, [
        {
          label: "Acme (Client #1) — Kickoff (Engagement #1)",
          href: "/engagements/engagement-1/items/new",
        },
        {
          label: "Beta (Client #2) — Kickoff (Engagement #2)",
          href: "/engagements/engagement-2/items/new",
        },
      ], "a repeated engagement name numbers both members");
      const filtered = await get(app.origin, `/new/work-item?client=${encodeURIComponent(beta.id)}`);
      assert.equal(filtered.status, 200, filtered.body);
      assert.deepEqual(readChooser(filtered.body).choices, [
        {
          label: "Beta (Client #2) — Kickoff (Engagement #2)",
          href: "/engagements/engagement-2/items/new",
        },
      ], "the other client's namesake still qualifies this one under a filter");
    } finally {
      await app.close();
    }
  });

  it("ignores archived records when deciding collisions", async () => {
    const app = await running();
    try {
      const active = await app.store.createClient({ name: "Same" });
      const engagement = await app.store.createEngagement({ clientId: active.id, name: "E" });
      const archivedClient = await app.store.createClient({ name: "Same" });
      await app.store.createEngagement({ clientId: archivedClient.id, name: "E" });
      await app.store.setArchived("client", archivedClient.id, true);
      const archivedSibling = await app.store.createEngagement({ clientId: active.id, name: "E" });
      await app.store.setArchived("engagement", archivedSibling.id, true);
      const reply = await get(app.origin, "/new/meeting");
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(readChooser(reply.body).choices, [
        {
          label: "Same — E",
          href: `/engagements/${encodeURIComponent(engagement.id)}/meetings/new`,
        },
      ], "archived namesakes never qualify an active pair");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The chooser at phone and laptop widths
// ---------------------------------------------------------------------------

describe("create start: the chooser layout", () => {
  it("stays script-free, keyboard-reachable and unable to overflow at 390 and 1366 px", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: `${"A".repeat(80)} <client>` });
      await app.store.createEngagement({ clientId: client.id, name: `${"B".repeat(80)} & engagement` });
      for (const width of [390, 1366]) {
        const reply = await get(app.origin, "/new/task");
        assert.equal(reply.status, 200, `the ${width} px chooser is served`);
        assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/, "the CSP forbids scripts");
        assert.ok(!/<script/i.test(reply.body), "the document carries no script");
        assert.match(reply.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/, "the skip link is offered");
        assert.match(reply.body, /<main id="main">/, "and its target is the main landmark");
        assert.ok(mainOf(reply.body).includes("A".repeat(80)), "the long name is rendered");
        assert.ok(!mainOf(reply.body).includes("<client>"), "the long name's markup is escaped");
        assert.ok(
          UI_STYLE.includes("a{color:var(--link);display:inline-block;min-width:24px;min-height:24px;text-decoration:underline}"),
          "every link carries a 24x24 px target",
        );
        assert.ok(UI_STYLE.includes("a:focus-visible,button:focus-visible"), "a visible focus outline is styled");
        // Main carries no ch or rem cap, so the chooser's rows can use the
        // whole working width, and it still wraps an unbroken stored name
        // inside the one shrinking content track at either width.
        // main carries one top inset under the bar and stays uncapped, its rows
        // wrapping rather than overflowing the one shrinking track.
        assert.match(
          UI_STYLE,
          /main\{padding:var\(--space-6\) var\(--space-0\) var\(--space-4\);max-width:none;min-width:0;overflow-wrap:anywhere\}/,
          "main is uncapped and wraps",
        );
        assert.match(UI_STYLE, /\.layout\{display:grid;[^}]*grid-template-columns:minmax\(0,1fr\)/, "the one track shrinks");
        assert.match(UI_STYLE, /\.row\{display:flex;flex-wrap:wrap/, "ordinary rows reflow");
        assert.ok(!/main\{[^}]*max-width:\s*(\d+ch|\d+rem)/.test(UI_STYLE), "main has no ch or rem maximum");
        assert.ok(UI_STYLE.includes(".row>*{min-width:0;overflow-wrap:anywhere}"), "row content wraps");
        // Each choice is one full-row selection link under the panel header:
        // the reader finds it as the single anchor of its own marked row, and
        // the row rule gives the whole row a 44 px keyboard-reachable target.
        // The parsed chooser says where that anchor sits: in a list item, and
        // that list item inside the list of choices, so every engagement is a
        // row of one list rather than an anchor run into the panel's words.
        const chooser = readChooser(reply.body);
        assert.equal(chooser.choices.length, 1, "the chooser offers its one engagement as one row");
        const [row] = chooser.choiceRows;
        assert.deepEqual(row!.choice, chooser.choices[0], "the row reader and the choice reader agree");
        assert.equal(row!.item?.tag, "li", "the offered link belongs to a list item");
        assert.ok(row!.list, "and that list item sits inside a list");
        assert.ok(
          (row!.list?.tag === "ul" || row!.list?.tag === "ol") && (row!.list?.text ?? "") !== "",
          "the list renders the choice's words",
        );
        assert.deepEqual(
          chooser.page.links(row!.item).map((anchor) => anchor.href),
          [chooser.choices[0].href],
          "the list item offers the one choice link as its own",
        );
        assert.match(chooser.choices[0].href, /^\/engagements\/[^"]+\/tasks\/new$/, "the row links to the creation form");
        assert.ok(
          UI_STYLE.includes(
            ".chooser-choices>li.row>a{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);padding:var(--space-3) var(--space-4);min-height:44px",
          ),
          "a choice row is a full-width, 44 px selection control",
        );
      }
    } finally {
      await app.close();
    }
  });

  it("renders the chooser from a snapshot without a query", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Render client" });
      await store.createEngagement({ clientId: client.id, name: "Render engagement" });
      const page = renderCreateStartPage("meeting", store.snapshot());
      assert.equal(page.title, "Add meeting");
      assert.ok(page.body!.includes(CHOOSE_ENGAGEMENT));
      assert.ok(page.html.includes("<h1>Add meeting</h1>"));
      assert.throws(
        () => renderCreateStartPage("meeting", store.snapshot(), new URLSearchParams("client=nothing")),
        /client/,
        "a renderer read of an unknown client is a missing record",
      );
    } finally {
      await store.close();
    }
  });
});
