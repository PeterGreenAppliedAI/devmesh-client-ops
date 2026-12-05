/**
 * The archive confirmation and the archived-records discovery rows.
 *
 * The suite uses the repository's existing conventions: Node's own test
 * runner, a real on-disk store over loopback HTTP, and a temporary workspace
 * per case. It asserts only what the shared renderer emits and what the store
 * records; the keyboard and viewport checks it stands in for are recorded in
 * the pull request body, because the repository carries no browser-test
 * dependency.
 *
 * A closed native `details` keeps its submit button out of the tab order and
 * cancels the action without a request, so the disclosure is checked in its
 * markup: no `open` attribute, `Archive…` as its first `summary`, the exact
 * explanatory sentence, and the same fieldless POST form the endpoint already
 * accepts. Every assertion is scoped to that disclosure or to one family's
 * discovery row, so navigation and ancestry links can never satisfy it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { archivedGroups, archivedPage } from "../src/archive-pages.ts";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import type { ArchiveKind } from "../src/archive.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "archive-ui-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly directory: string;
  close(): Promise<void>;
}

async function running(directory = tempDir()): Promise<Running> {
  const store = await openStore(directory);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    directory,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly origin?: string;
  readonly form?: Record<string, string>;
  readonly rawBody?: string;
}

function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.rawBody ?? (options.form === undefined ? "" : new URLSearchParams(options.form).toString());
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = options.origin ?? base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `redirect location must be internal, got ${location}`);
  return location;
}

interface Seeds {
  readonly client: { id: string; name: string };
  readonly engagement: { id: string; name: string };
  readonly project: { id: string; name: string };
  readonly task: { id: string; title: string };
  readonly item: { id: string; title: string };
  readonly meeting: { id: string; title: string; date: string };
}

async function seed(store: Store): Promise<Seeds> {
  const client = await store.createClient({ name: "Acme <Ltd>" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery & design" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Prototype \"pilot\"" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Draft <spec>",
    status: "open",
  });
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    kind: "blocker",
    title: 'Blocked "today"',
    state: "open",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Kickoff <call>",
    date: "2028-02-29",
  });
  return { client, engagement, project, task, item, meeting };
}

type Family = "clients" | "engagements" | "projects" | "tasks" | "items";

function flagOf(store: Store, family: Family, id: string): boolean | undefined {
  const snap = store.snapshot();
  const records =
    family === "clients"
      ? snap.clients
      : family === "engagements"
        ? snap.engagements
        : family === "projects"
          ? snap.projects
          : family === "tasks"
            ? snap.tasks
            : snap.items;
  const record = records.find((candidate) => candidate.id === id) as { archived?: boolean } | undefined;
  return record?.archived;
}

function storeBytes(directory: string): string {
  return readFileSync(join(directory, "workspace.json"), "utf8");
}

/** The one section of a discovery page belonging to a family. */
function sectionOf(body: string, title: string): string {
  const at = body.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  if (at < 0) return "";
  return body.slice(at, body.indexOf("</section>", at));
}

function rowsOf(body: string, title: string): string[] {
  return [...sectionOf(body, title).matchAll(/<li class="row">[\s\S]*?<\/li>/g)].map((row) => row[0]);
}

function unarchiveForms(body: string, action: string): string[] {
  return [...body.matchAll(/<form[\s\S]*?<\/form>/g)].flatMap((form) =>
    form[0].includes(`action="${escapeHtml(action)}"`) ? [form[0]] : [],
  );
}

function archiveDisclosure(body: string): string | null {
  const match = /<details class="archive-control">([\s\S]*?)<\/details>/.exec(body);
  return match === null ? null : match[0];
}

// ---------------------------------------------------------------------------
// The closed confirmation disclosure
// ---------------------------------------------------------------------------

describe("archive confirmation is a closed native disclosure", () => {
  it("renders Archive… first, the exact sentence, and one fieldless danger POST form", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const detail = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.equal(detail.status, 200);
      assert.ok(!detail.body.includes("This record is archived"), "an active record has no notice");

      const disclosure = archiveDisclosure(detail.body);
      assert.ok(disclosure !== null, "the detail page offers one archive disclosure");
      assert.ok(!/<details class="archive-control" open/.test(disclosure!), "the disclosure starts closed");
      assert.ok(
        disclosure!.startsWith('<details class="archive-control">\n<summary>Archive…</summary>'),
        "Archive… is the first summary of the closed disclosure",
      );
      assert.ok(
        disclosure!.includes(
          "<p>Archiving hides this record from normal lists. You can restore it later.</p>",
        ),
        "the exact explanatory sentence is shown",
      );
      assert.ok(
        disclosure!.includes(
          `<form method="post" action="/tasks/${s.task.id}/archive"><button type="submit" class="action-danger">Confirm archive</button></form>`,
        ),
        "the existing POST form carries the danger-styled Confirm archive button",
      );
      const form = /<form[\s\S]*?<\/form>/.exec(disclosure!)![0];
      assert.ok(!form.includes("name="), "the confirmation posts no fields");
    } finally {
      await server.close();
    }
  });

  it("leaves the store, the journal and the workspace bytes unchanged across repeated reads", async () => {
    // A closed details submits nothing and its two keyboard toggles issue no
    // request; the automated stand-in reads the page repeatedly and proves no
    // write happened.
    const server = await running();
    try {
      const s = await seed(server.store);
      const bytes = storeBytes(server.directory);
      const snapshotJSON = JSON.stringify(server.store.snapshot());
      const activityJSON = JSON.stringify(server.store.snapshot().activity ?? []);
      for (let round = 0; round < 3; round += 1) {
        const reply = await send(server.origin, { path: `/tasks/${s.task.id}` });
        assert.equal(reply.status, 200);
        assert.ok(archiveDisclosure(reply.body) !== null, "the closed disclosure is shown");
        assert.ok(reply.body.includes(`action="/tasks/${s.task.id}/archive"`), "its target is unchanged");
      }
      assert.equal(JSON.stringify(server.store.snapshot()), snapshotJSON, "the snapshot is unchanged");
      assert.equal(JSON.stringify(server.store.snapshot().activity ?? []), activityJSON, "no journal event");
      assert.equal(storeBytes(server.directory), bytes, "workspace.json bytes are unchanged");
      assert.equal(flagOf(server.store, "tasks", s.task.id), undefined, "the task keeps no flag");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Confirm archive and Restore
// ---------------------------------------------------------------------------

describe("Confirm archive and the single Restore", () => {
  it("confirms exactly one scoped POST, appends one event and lists the task once", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const eventsBefore = (server.store.snapshot().activity ?? []).length;

      const archived = await send(server.origin, { method: "POST", path: `/tasks/${s.task.id}/archive` });
      assert.equal(archived.status, 303);
      assert.equal(redirectTarget(archived), `/tasks/${s.task.id}`);
      assert.equal(flagOf(server.store, "tasks", s.task.id), true, "the task flag is set");

      const journal = server.store.snapshot().activity ?? [];
      const archiveEvents = journal.filter(
        (event) => event.action === "archive" && event.targetKind === "task" && event.targetId === s.task.id,
      );
      assert.equal(archiveEvents.length, 1, "exactly one archive event for that task");
      assert.equal(journal.length, eventsBefore + 1, "no other event was appended");

      const tasks = await send(server.origin, { path: "/tasks" });
      assert.equal(tasks.status, 200);
      const taskSection = tasks.body.slice(tasks.body.indexOf("<h1>"), tasks.body.indexOf("</section>"));
      assert.ok(!taskSection.includes(`href="/tasks/${s.task.id}"`), "the archived task leaves the active list");

      const archivedPageReply = await send(server.origin, { path: "/archived" });
      const rows = rowsOf(archivedPageReply.body, "Tasks");
      assert.equal(rows.length, 1, "the Tasks section holds exactly one row");
      assert.ok(rows[0].includes(`href="/tasks/${s.task.id}"`));
    } finally {
      await server.close();
    }
  });

  it("offers exactly one Restore on the archived detail and returns the task to the active list", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("task", s.task.id, true);

      const detail = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.equal(detail.status, 200);
      assert.ok(detail.body.includes("This record is archived"), "the notice is shown");
      const restores = unarchiveForms(detail.body, `/tasks/${s.task.id}/unarchive`);
      assert.equal(restores.length, 1, "exactly one Restore form on the detail page");
      assert.ok(
        restores[0].includes('<button type="submit" class="action-secondary">Restore</button>'),
        "the Restore is the ordinary secondary action",
      );
      assert.ok(!archiveDisclosure(detail.body), "an archived record offers no archive disclosure");

      const restored = await send(server.origin, { method: "POST", path: `/tasks/${s.task.id}/unarchive` });
      assert.equal(restored.status, 303);
      assert.equal(redirectTarget(restored), `/tasks/${s.task.id}`);
      assert.equal(flagOf(server.store, "tasks", s.task.id), undefined, "the flag is removed");

      const tasks = await send(server.origin, { path: "/tasks" });
      assert.ok(tasks.body.includes(`href="/tasks/${s.task.id}"`), "the task returns to the active list");
      const archivedPageReply = await send(server.origin, { path: "/archived" });
      assert.ok(!archivedPageReply.body.includes(`href="/tasks/${s.task.id}"`), "its discovery row is gone");
      const back = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.ok(archiveDisclosure(back.body) !== null, "the closed archive control returns");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// One Restore control per target per detail page
// ---------------------------------------------------------------------------

describe("one Restore control per target per detail page", () => {
  it("counts exactly one unarchive form on each directly archived family's detail and edit page", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const families: Array<{ family: Family; kind: ArchiveKind; id: string; path: string }> = [
        { family: "clients", kind: "client", id: s.client.id, path: `/clients/${s.client.id}` },
        { family: "engagements", kind: "engagement", id: s.engagement.id, path: `/engagements/${s.engagement.id}` },
        { family: "projects", kind: "project", id: s.project.id, path: `/projects/${s.project.id}` },
        { family: "tasks", kind: "task", id: s.task.id, path: `/tasks/${s.task.id}` },
        { family: "items", kind: "item", id: s.item.id, path: `/items/${s.item.id}` },
      ];
      for (const target of families) {
        await server.store.setArchived(target.kind, target.id, true);
        const action = `/${target.family}/${target.id}/unarchive`;

        const detail = await send(server.origin, { path: target.path });
        assert.equal(detail.status, 200, target.path);
        assert.equal(unarchiveForms(detail.body, action).length, 1, `${target.family} detail has one Restore`);
        assert.ok(!archiveDisclosure(detail.body), `${target.family} detail offers no archive disclosure`);

        const edit = await send(server.origin, { path: `${target.path}/edit` });
        assert.equal(edit.status, 200, `${target.path}/edit`);
        assert.equal(unarchiveForms(edit.body, action).length, 1, `${target.family} edit page has one Restore`);

        await server.store.setArchived(target.kind, target.id, false);
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the archive disclosure on an inherited-only record and names its archived ancestor", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("project", s.project.id, true);

      const detail = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.equal(detail.status, 200);
      const notice = /<div class="archive-notice" role="status">([\s\S]*?)<\/div>/.exec(detail.body);
      assert.ok(notice !== null, "an inherited record keeps its notice");
      assert.ok(
        notice![1].includes(`<a href="/projects/${s.project.id}">${escapeHtml(s.project.name)}</a>`),
        "the notice names the archived ancestor and links its exact detail",
      );
      assert.match(notice![1], /Restoring that ancestor reveals it here\./);
      assert.equal(unarchiveForms(detail.body, `/tasks/${s.task.id}/unarchive`).length, 0, "no inherited restore");
      const disclosure = archiveDisclosure(detail.body);
      assert.ok(disclosure !== null, "the inherited-only record keeps its archive disclosure");
      assert.ok(disclosure!.includes(`action="/tasks/${s.task.id}/archive"`), "its own flag is still offered");

      const edit = await send(server.origin, { path: `/tasks/${s.task.id}/edit` });
      assert.equal(edit.status, 200);
      assert.ok(edit.body.includes(`href="/projects/${s.project.id}"`), "the edit notice links the ancestor");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Discovery rows
// ---------------------------------------------------------------------------

describe("archived discovery rows are compact and readable", () => {
  it("renders the leap-day meeting once with the warning badge, a readable date and the project link", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await send(server.origin, { method: "POST", path: `/projects/${s.project.id}/archive` });
      assert.equal(flagOf(server.store, "projects", s.project.id), true);

      const reply = await send(server.origin, { path: "/archived" });
      assert.equal(reply.status, 200);
      const rows = rowsOf(reply.body, "Meetings");
      assert.equal(rows.length, 1, "exactly one meeting row");
      const row = rows[0];
      assert.ok(row.includes(`href="/meetings/${s.meeting.id}"`), "the row links the meeting's own detail");
      assert.ok(
        row.includes('<span class="badge badge-warning" data-tone="warning">Archived</span>'),
        "the shared Archived warning badge",
      );
      assert.ok(
        row.includes('<time datetime="2028-02-29">Tue 29 Feb 2028</time>'),
        "the stored date is readable, inside a semantic time",
      );
      const projectLink = `<a href="/projects/${s.project.id}">${escapeHtml(s.project.name)}</a>`;
      assert.ok(
        row.includes(`It is hidden through an archived ancestor: ${projectLink}.`),
        "the explanation names and links the archived project",
      );
      assert.ok(
        row.includes(`Restoring that archived ancestor reveals it here: ${projectLink}.`),
        "one flag hides the record, so the singular restoration instruction is used",
      );
      assert.ok(!/must be restored/.test(row), "the plural instruction is not used for a single flag");
      assert.ok(row.includes(`Project: ${projectLink}`), "the stored ancestry chain is kept beside the explanation");
      const badges = [...row.matchAll(/<span class="badge[^"]*"[^>]*>([\s\S]*?)<\/span>/g)].map((badge) => badge[1]);
      assert.deepEqual(badges, ["Archived"], "the row carries one badge, and it is the shared Archived badge");
      assert.ok(!row.includes("meeting 2028-02-29"), "the stored date is not a raw badge");

      const detail = await send(server.origin, { path: `/meetings/${s.meeting.id}` });
      assert.equal(detail.status, 200);
      assert.ok(!detail.body.includes(`action="/meetings/${s.meeting.id}/archive"`), "no meeting archive form");
      assert.ok(!detail.body.includes(`action="/meetings/${s.meeting.id}/unarchive"`), "no meeting restore form");
      for (const action of ["archive", "unarchive"]) {
        const refused = await send(server.origin, { method: "POST", path: `/meetings/${s.meeting.id}/${action}` });
        assert.equal(refused.status, 404, `POST /meetings/:id/${action} is refused`);
      }
      const meeting = server.store.snapshot().meetings.find((candidate) => candidate.id === s.meeting.id)!;
      assert.equal("archived" in meeting, false, "a meeting still has no flag");
    } finally {
      await server.close();
    }
  });

  it("renders one row per eligible record under its family, in stored order, with every restoration link", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("client", s.client.id, true);
      await server.store.setArchived("project", s.project.id, true);
      await server.store.setArchived("task", s.task.id, true);

      const groups = archivedGroups(server.store.snapshot());
      // The engagement is inherited-only through its archived client and sits
      // under its own family; nothing is moved to the ancestor's heading.
      assert.deepEqual(groups.map((group) => group.title), [
        "Clients",
        "Engagements",
        "Projects",
        "Tasks",
        "Work items",
        "Meetings",
      ]);
      assert.deepEqual(
        groups.flatMap((group) => group.entries.map((entry) => [entry.family, entry.reason])),
        [
          ["clients", "self"],
          ["engagements", `client:${s.client.id}`],
          ["projects", "self"],
          ["tasks", "self"],
          ["items", `client:${s.client.id}`],
          ["meetings", `client:${s.client.id}`],
        ],
      );
      for (const group of groups) {
        for (const entry of group.entries) {
          assert.equal(entry.inheritedOnly, entry.reason !== "self", `${entry.family} inheritance`);
          assert.equal(entry.href, entry.entry.href, "the row keeps its own detail href");
          assert.ok(entry.explanation !== "", "every row carries an explanation");
          if (entry.inheritedOnly) {
            // The explanation, the restoration targets and the ordered chain are
            // separate fields: the explanation names only the first ancestor,
            // every target is linked, and the chain is the whole ancestry.
            assert.match(entry.explanation, /^It is hidden through an archived ancestor: /, entry.family);
            assert.ok(!entry.explanation.includes(" · "), `${entry.family} explanation holds no chain`);
            assert.ok(!entry.explanation.includes("must be restored"), `${entry.family} explanation holds no guidance`);
            assert.ok(entry.restorationTargets.length > 0, `${entry.family} names its restoration targets`);
            assert.ok(
              entry.restoration.startsWith(
                entry.restorationTargets.length === 1
                  ? "Restoring that archived ancestor reveals it here: "
                  : `All ${entry.restorationTargets.length} linked archived ancestors must be restored to reveal this record: `,
              ),
              `${entry.family} guidance matches its target count`,
            );
            assert.match(entry.chain, /^Client: <a href="\/clients\//, `${entry.family} chain starts at the client`);
          } else {
            assert.equal(entry.explanation, "This record carries its own archive flag.");
            assert.equal(entry.restoration, "", "an own-flag row offers no ancestor guidance");
            assert.equal(entry.restorationTargets.length, 0);
          }
        }
      }

      const reply = await send(server.origin, { path: "/archived" });
      assert.equal(reply.status, 200);
      for (const group of groups) {
        assert.equal(rowsOf(reply.body, group.title).length, group.entries.length, `${group.title} rows`);
      }

      const itemRows = rowsOf(reply.body, "Work items");
      assert.equal(itemRows.length, 1);
      const itemRow = itemRows[0];
      assert.ok(itemRow.includes(`href="/items/${s.item.id}"`), "the item keeps its own detail link");
      assert.ok(
        itemRow.includes(
          `It is hidden through an archived ancestor: <a href="/clients/${s.client.id}">${escapeHtml(s.client.name)}</a>.`,
        ),
        "the explanation names the first archived ancestor in client–engagement–project order",
      );
      assert.ok(
        itemRow.includes(
          `All 2 linked archived ancestors must be restored to reveal this record: <a href="/clients/${s.client.id}">${escapeHtml(s.client.name)}</a>, <a href="/projects/${s.project.id}">${escapeHtml(s.project.name)}</a>.`,
        ),
        "two flags hide the record, so every linked archived ancestor is named as a restoration target",
      );
      assert.ok(!/Restoring that archived ancestor reveals it here/.test(itemRow), "the singular form is not used");
      const itemEntry = groups.find((group) => group.family === "items")!.entries[0];
      assert.deepEqual(
        itemEntry.restorationTargets.map((target) => target.href),
        [`/clients/${s.client.id}`, `/projects/${s.project.id}`],
        "both flagged ancestors are restoration targets, in stored order",
      );
      assert.equal(itemEntry.explanation.endsWith("."), true);
      assert.ok(!itemEntry.chain.includes("must be restored"), "the chain carries no guidance");
      for (const [path, name] of [
        [`/clients/${s.client.id}`, s.client.name],
        [`/engagements/${s.engagement.id}`, s.engagement.name],
        [`/projects/${s.project.id}`, s.project.name],
      ] as const) {
        assert.ok(itemRow.includes(`href="${path}"`), `the complete ancestry chain links ${path}`);
        assert.ok(itemRow.includes(escapeHtml(name)), `the complete ancestry chain names ${path}`);
      }
      assert.ok(
        itemRow.includes(`Client: <a href="/clients/${s.client.id}">`)
          && itemRow.includes(`Engagement: <a href="/engagements/${s.engagement.id}">`)
          && itemRow.includes(`Project: <a href="/projects/${s.project.id}">`),
        "inherited rows carry the same complete, ordered ancestry chain direct rows render",
      );
      assert.ok(
        itemRow.indexOf(`href="/clients/${s.client.id}"`) < itemRow.indexOf(`href="/projects/${s.project.id}"`),
        "the stored ancestry order is kept",
      );

      const taskRows = rowsOf(reply.body, "Tasks");
      assert.equal(taskRows.length, 1);
      assert.ok(taskRows[0].includes("This record carries its own archive flag."), "the own-flag sentence");
      const badgeText = [...taskRows[0].matchAll(/<span class="badge[^"]*"[^>]*>([\s\S]*?)<\/span>/g)].map((b) => b[1]);
      assert.deepEqual(badgeText, ["Archived"], "the reason text is not a second badge");
    } finally {
      await server.close();
    }
  });

  it("keeps the empty sentence and the Clients destination together", async () => {
    const store = await openStore(tempDir());
    try {
      const page = archivedPage(store);
      assert.match(page.html, /No archived records yet\./);
      assert.match(page.html, /<a href="\/clients" class="ui-link">Go to Clients<\/a>/);
      assert.ok(
        page.html.indexOf("No archived records yet.") < page.html.indexOf('href="/clients" class="ui-link">Go to Clients'),
        "the sentence and its destination sit together",
      );
    } finally {
      await store.close();
    }
  });

  it("wraps long names without horizontal scroll and keeps the focus ring on a summary", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const longClient = await server.store.createClient({ name: `Very long client name ${"x".repeat(120)}` });
      await server.store.setArchived("client", longClient.id, true);
      const reply = await send(server.origin, { path: "/archived" });
      assert.equal(reply.status, 200);
      const rows = rowsOf(reply.body, "Clients");
      assert.equal(rows.length, 1);
      assert.ok(rows[0].startsWith('<li class="row">'), "one compact row");
      assert.ok(reply.body.includes(".row{display:flex;flex-wrap:wrap"), "rows wrap");
      assert.ok(reply.body.includes(".row>*{min-width:0;overflow-wrap:anywhere}"), "row children break anywhere");
      assert.ok(
        reply.body.includes("summary:focus-visible") && reply.body.includes("outline:3px solid var(--focus)"),
        "a summary keeps its focus ring",
      );
      const detail = await send(server.origin, { path: `/tasks/${s.task.id}` });
      assert.ok(detail.body.includes("<summary>Archive…</summary>"), "one keyboard-operable summary");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The existing endpoints are unchanged
// ---------------------------------------------------------------------------

describe("archive endpoints keep their contract", () => {
  it("refuses GET with 405 without mutation and accepts a valid fieldless POST", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      for (const action of ["archive", "unarchive"]) {
        const before = storeBytes(server.directory);
        const read = await send(server.origin, { path: `/tasks/${s.task.id}/${action}` });
        assert.equal(read.status, 405, action);
        assert.equal(read.headers.allow, "GET, POST");
        assert.equal(flagOf(server.store, "tasks", s.task.id), undefined, `${action} GET never writes`);
        assert.equal(storeBytes(server.directory), before, `${action} GET left the file untouched`);
      }
      const accepted = await send(server.origin, { method: "POST", path: `/tasks/${s.task.id}/archive` });
      assert.equal(accepted.status, 303);
      assert.equal(flagOf(server.store, "tasks", s.task.id), true);
      const restored = await send(server.origin, { method: "POST", path: `/tasks/${s.task.id}/unarchive` });
      assert.equal(restored.status, 303);
      assert.equal(flagOf(server.store, "tasks", s.task.id), undefined);
    } finally {
      await server.close();
    }
  });

  it("refuses an ordinary archive body over 16,384 bytes without a write", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const before = storeBytes(server.directory);
      const overBody = "id=" + "x".repeat(16 * 1024 - 2) + "y";
      assert.ok(Buffer.byteLength(overBody) > 16 * 1024, "the body is one byte past the budget");
      const refused = await send(server.origin, { method: "POST", path: `/tasks/${s.task.id}/archive`, rawBody: overBody });
      assert.equal(refused.status, 413, "the ordinary budget still applies");
      assert.equal(flagOf(server.store, "tasks", s.task.id), undefined, "nothing was archived");
      assert.equal(storeBytes(server.directory), before, "workspace.json is untouched");
      const inside = await send(server.origin, {
        method: "POST",
        path: `/tasks/${s.task.id}/archive`,
        rawBody: "id=" + "x".repeat(100),
      });
      assert.equal(inside.status, 400, "a conflicting id inside the budget is refused by the route");
      assert.equal(flagOf(server.store, "tasks", s.task.id), undefined);
    } finally {
      await server.close();
    }
  });
});
