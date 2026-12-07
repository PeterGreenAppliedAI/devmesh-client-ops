/**
 * The Search destination: one fixed, GET-only workspace route served through
 * the production route table, its form, its seven ranked groups and its passage
 * links, exercised over real loopback HTTP against a temporary on-disk store.
 *
 * Every assertion reads the served document through the shared collection
 * reader: the query control's own value, the guidance and no-results sentence,
 * each group's heading, count caption, actions and rows in the selector's own
 * order. A passage row is identified by its meeting, transcript, source and
 * passage ids together and followed to the transcript reader, so a Search link
 * is only accepted when the reader serves the anchor it names. The read-only
 * boundary is checked by comparing `workspace.json` bytes and the activity
 * journal before and after the search requests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type RouteRequest, type Routes, type StartedServer } from "../src/server.ts";
import { escapeHtml } from "../src/html.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";
import {
  selectWorkspaceSearch,
  type WorkspaceSearchPassageHit,
  type WorkspaceSearchResults,
} from "../src/workspace-search.ts";
import {
  renderSearchPage,
  renderSearchPassages,
  SEARCH_NO_RESULTS,
  SEARCH_PROMPT,
} from "../src/search-pages.ts";
import { get, renderedPassages, splitLink, unescapeHtml } from "./fixtures/transcript-http.ts";
import { readSearch, type SearchHit } from "./collection-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "search-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * Send one request over loopback HTTP with the canonical Host header and, for a
 * POST, a matching Origin unless the caller omits it deliberately.
 */
function send(
  base: string,
  options: {
    method?: string;
    path?: string;
    body?: string;
    headers?: Record<string, string>;
    omitOrigin?: boolean;
  } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.body ?? "";
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (options.omitOrigin !== true) headers.origin = base;
  }
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name] = value;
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

async function running(
  options: { routes?: (store: Store) => Routes; store?: Store } = {},
): Promise<{ origin: string; store: Store; directory: string; close(): Promise<void> }> {
  const directory = tempDir();
  const store = options.store ?? (await openStore(directory));
  const routes = options.routes === undefined ? registerRoutes(store) : options.routes(store);
  let server: StartedServer;
  try {
    server = await startServer({ store, port: 0, routes });
  } catch (error) {
    await store.close();
    throw error;
  }
  return {
    origin: server.origin,
    store,
    directory,
    async close() {
      await server.close();
      if (options.store === undefined) await store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading the rendered page
// ---------------------------------------------------------------------------

function mainOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark closes");
  return body.slice(start, end);
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

/** One client, its engagement, a matching task and one archived matching task. */
async function seedAmpersand(
  store: Store,
): Promise<{ clientId: string; engagementId: string; taskId: string; archivedTaskId: string }> {
  const client = await store.createClient({ name: "A&B <West>" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "A&B",
    owner: "Sam",
    status: "open",
    priority: "normal",
  });
  const archived = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "A&B archive",
    owner: "Sam",
    status: "open",
    priority: "normal",
  });
  await store.setArchived("task", archived.id, true);
  return { clientId: client.id, engagementId: engagement.id, taskId: task.id, archivedTaskId: archived.id };
}

/** One match in each of the seven families, under one client. */
async function seedEveryFamily(store: Store): Promise<void> {
  const client = await store.createClient({ name: "Zephyr <client>" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Zephyr engagement" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Zephyr project" });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Zephyr task",
    owner: "Sam",
    status: "open",
    priority: "normal",
  });
  await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "blocker",
    title: "Zephyr item",
    state: "open",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Zephyr meeting",
    date: "2026-09-09",
    notes: "Notes.",
  });
  await transcriptService(store).importTranscript(
    { kind: "paste", text: "Zephyr spoken words." },
    { meetingId: meeting.id },
  );
}

// ---------------------------------------------------------------------------
// The acceptance cases
// ---------------------------------------------------------------------------

describe("search: the destination, its form and its guidance", () => {
  it("serves an empty workspace with the shared shell and the labelled GET form", async () => {
    const app = await running();
    try {
      const reply = await send(app.origin, { path: "/search" });
      assert.equal(reply.status, 200, reply.body);
      assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.match(reply.body, /<title>Search<\/title>/);
      assert.match(reply.body, /<h1>Search<\/h1>/);
      assert.match(reply.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/);
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      const page = readSearch(reply.body);
      assert.equal(page.formAction, "/search", "the form targets /search");
      assert.equal(page.formMethod, "get", "the form is a native GET");
      assert.equal(page.queryLabel, "Search the workspace");
      assert.equal(page.query, "", "the query control is empty");
      assert.equal(page.submitLabel, "Search");
      assert.equal(page.prompt, SEARCH_PROMPT, "the initial guidance is shown");
      assert.equal(page.noResults, "");
      assert.deepEqual(page.headings, [], "no result group is rendered");
    } finally {
      await app.close();
    }
  });

  it("keeps a whitespace-only first q while a nonblank second q is ignored", async () => {
    const app = await running();
    try {
      await seedAmpersand(app.store);
      const reply = await send(app.origin, { path: "/search?q=%20%20&q=A%26B" });
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      assert.equal(page.query, "  ", "the first value is retained verbatim");
      assert.equal(page.prompt, SEARCH_PROMPT, "blank input shows the guidance");
      assert.deepEqual(page.headings, [], "no result group is rendered");
    } finally {
      await app.close();
    }
  });

  it("ranks one client and one task for A&B and never an archived task", async () => {
    const app = await running();
    try {
      const seeded = await seedAmpersand(app.store);
      const reply = await send(app.origin, { path: "/search?q=A%26B&q=missing" });
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      assert.equal(page.query, "A&B", "the decoded first value fills the input");
      assert.deepEqual(page.headings, ["Clients", "Tasks"], "only matching families show");
      const clients = page.group("Clients")!;
      const tasks = page.group("Tasks")!;
      assert.equal(clients.key, "clients", "the Clients section carries its family key");
      assert.equal(tasks.key, "tasks", "the Tasks section carries its family key");
      assert.equal(clients.range, "Showing 1 of 1");
      assert.equal(tasks.range, "Showing 1 of 1");
      assert.deepEqual(clients.rows.map((row) => [row.family, row.id]), [["clients", seeded.clientId]]);
      assert.deepEqual(clients.rows.map((row) => [row.title, row.href]), [["A&B <West>", `/clients/${seeded.clientId}`]]);
      assert.deepEqual(tasks.rows.map((row) => [row.family, row.id]), [["tasks", seeded.taskId]]);
      assert.deepEqual(tasks.rows.map((row) => [row.title, row.href]), [["A&B", `/tasks/${seeded.taskId}`]]);
      assert.equal(tasks.rows[0].field("Client")?.text, "A&B <West>");
      assert.equal(tasks.rows[0].field("Engagement")?.text, "Delivery");
      assert.ok(mainOf(reply.body).includes("A&amp;B &lt;West&gt;"), "names are escaped literally");
      assert.ok(!mainOf(reply.body).includes("A&B <West>"), "raw markup never reaches the document");
      assert.ok(!mainOf(reply.body).includes(seeded.archivedTaskId), "the archived task is absent");
      assert.deepEqual(
        page.resultLinks.map((entry) => entry.href).sort(),
        [`/clients/${seeded.clientId}`, `/tasks/${seeded.taskId}`].sort(),
        "the sidebar's links do not add results",
      );
    } finally {
      await app.close();
    }
  });

  it("shows the exact no-results sentence for a decoded literal that matches nothing", async () => {
    const app = await running();
    try {
      await seedAmpersand(app.store);
      const reply = await send(app.origin, { path: "/search?q=A%2526B" });
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      assert.equal(page.query, "A%26B", "the once-decoded value is retained and escaped");
      assert.equal(page.formMethod, "get");
      assert.equal(page.submitLabel, "Search");
      assert.equal(page.noResults, SEARCH_NO_RESULTS, "the exact no-results sentence is shown");
      assert.equal(page.prompt, "", "the initial guidance is not shown");
      assert.deepEqual(page.headings, [], "zero total matches renders no group");
    } finally {
      await app.close();
    }
  });
});

describe("search: the destination read through the collection reader", () => {
  it("D1 reads Pricing from the query control and shows 20 of 21 tasks in selector order", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Pricing" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      for (let index = 1; index <= 20; index += 1) {
        await app.store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: `Pricing task ${index}`,
          owner: "Sam",
          status: "open",
          priority: "normal",
        });
      }
      // A late-created exact match: its insertion order differs from the
      // selector's ranking order, so the rendered rows prove the selector is
      // the source of both order and membership.
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Pricing",
        owner: "Sam",
        status: "open",
        priority: "normal",
      });
      const reply = await send(app.origin, { path: "/search?q=Pricing" });
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      assert.equal(page.query, "Pricing", "the query control shows the submitted query");
      assert.equal(page.formAction, "/search", "the form still targets the fixed Search route");
      assert.equal(page.formMethod, "get", "the form is a plain GET");
      const tasks = page.group("Tasks");
      assert.notEqual(tasks, undefined, "the match lands in Tasks");
      assert.equal(tasks!.range, "Showing 20 of 21");
      assert.equal(tasks!.shown, 20);
      assert.equal(tasks!.total, 21);
      assert.equal(tasks!.rows.length, 20, "exactly the bounded 20 rows are drawn");
      const selected = selectWorkspaceSearch(app.store.snapshot(), "Pricing");
      assert.deepEqual(
        tasks!.rows.map((row) => [row.title, row.href]),
        selected.tasks.hits.map((hit) => [hit.title, `/tasks/${encodeURIComponent(hit.id)}`]),
        "the drawn rows are the selector's first 20 hits, in its order",
      );
      assert.deepEqual(
        [tasks!.rows[0].title, tasks!.rows[0].href],
        ["Pricing", "/tasks/task-21"],
        "the late exact match ranks first",
      );
      assert.deepEqual(
        tasks!.actions.map((entry) => [entry.label, entry.href]),
        [["Add task", "/new/task"]],
        "the Tasks header offers Add task at its fixed creation URL",
      );
      // The Clients family also matches the word Pricing, and is drawn first.
      assert.deepEqual(page.headings, ["Clients", "Tasks"], "only the matching families are drawn, in order");
      assert.equal(page.group("Clients")!.range, "Showing 1 of 1");
    } finally {
      await app.close();
    }
  });
});

describe("search: the seven groups", () => {
  it("renders every family in the required order with the selector's rows", async () => {
    const app = await running();
    try {
      await seedEveryFamily(app.store);
      const reply = await send(app.origin, { path: "/search?q=Zephyr" });
      assert.equal(reply.status, 200, reply.body);
      const snapshot = app.store.snapshot();
      const selected: WorkspaceSearchResults = selectWorkspaceSearch(snapshot, "Zephyr");
      const page = readSearch(reply.body);
      const groups = page.groups;
      assert.deepEqual(
        groups.map((group) => group.title),
        ["Clients", "Engagements", "Projects", "Tasks", "Work items", "Meetings", "Passages"],
      );
      const expected = [
        selected.clients,
        selected.engagements,
        selected.projects,
        selected.tasks,
        selected.items,
        selected.meetings,
        selected.passages,
      ];
      for (const [index, group] of groups.entries()) {
        const source = expected[index];
        assert.equal(group.shown, source.hits.length, `${group.title} shown count`);
        assert.equal(group.total, source.total, `${group.title} total count`);
        assert.equal(group.range, `Showing ${source.hits.length} of ${source.total}`, `${group.title} count`);
        assert.equal(group.rows.length, source.hits.length, `${group.title} rows`);
      }
      const prefixes = ["/clients/", "/engagements/", "/projects/", "/tasks/", "/items/", "/meetings/"];
      for (const [index, prefix] of prefixes.entries()) {
        const source = expected[index];
        const rows = groups[index].rows;
        assert.equal(rows.length, source.hits.length, `${groups[index].title} has one row per hit`);
        for (const [hitIndex, hit] of source.hits.entries()) {
          assert.equal(rows[hitIndex].href, `${prefix}${encodeURIComponent(hit.id)}`);
          assert.equal(rows[hitIndex].title, hit.title);
          assert.equal(rows[hitIndex].id, hit.id, "the row states its stored id");
        }
      }
      assert.ok(groups[4].rows[0].href.startsWith("/items/"), "work items link their own family");
      const passage = selected.passages.hits[0];
      assert.notEqual(passage, undefined);
      const passageRow = groups[6].rows[0];
      assert.deepEqual(
        [passageRow.meetingId, passageRow.transcriptId, passageRow.sourceId, passageRow.passageId],
        [passage!.meetingId, passage!.transcriptId, passage!.sourceId, passage!.id],
        "the passage row states all four stored ids",
      );
      assert.equal(passageRow.field("Meeting")?.text, passage!.meetingTitle);
      assert.equal(passageRow.field("Excerpt")?.text, passage!.excerpt, "the exact excerpt is displayed");
      assert.ok(passageRow.outer.includes(escapeHtml(passage!.excerpt)), "the excerpt is escaped into the row");
      assert.equal(passageRow.field("Source")?.links[0]?.label, passage!.title, "the source filename is displayed");
    } finally {
      await app.close();
    }
  });

  it("keeps only the selector's first 20 task rows and shows the exact total", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Bulk" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Bulk work" });
      for (let index = 1; index <= 20; index += 1) {
        await app.store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: `Bulk task ${index} extra`,
          owner: "Sam",
          status: "open",
          priority: "normal",
        });
      }
      // A late-created exact match displaces the worst kept hit.
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Bulk",
        owner: "Sam",
        status: "open",
        priority: "normal",
      });
      const reply = await send(app.origin, { path: "/search?q=Bulk" });
      assert.equal(reply.status, 200, reply.body);
      const tasks = readSearch(reply.body).group("Tasks");
      assert.notEqual(tasks, undefined, "the Tasks group is rendered");
      assert.equal(tasks!.range, "Showing 20 of 21");
      assert.equal(tasks!.shown, 20);
      assert.equal(tasks!.total, 21);
      const selected = selectWorkspaceSearch(app.store.snapshot(), "Bulk");
      assert.equal(selected.tasks.total, 21, "the selector counts every eligible match");
      assert.deepEqual(
        tasks!.rows.map((row) => row.href),
        selected.tasks.hits.map((hit) => `/tasks/${encodeURIComponent(hit.id)}`),
        "the rendered hrefs are the selector's first 20 ids in order",
      );
    } finally {
      await app.close();
    }
  });
});

describe("search: passages through the reader", () => {
  it("follows a Search link to the reader page two and asserts the fragment row", async () => {
    const app = await running();
    try {
      const client = await app.store.createClient({ name: "Reader" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Reading" });
      const meeting = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Reader meeting",
        date: "2026-09-09",
        notes: "Notes.",
      });
      const paragraphs = Array.from({ length: 21 }, (_unused, index) =>
        index === 20 ? "Quokka appears once here." : `Paragraph ${index + 1} of the record.`,
      );
      const imported = await transcriptService(app.store).importTranscript(
        { kind: "paste", text: paragraphs.join("\n\n") },
        { meetingId: meeting.id },
      );
      const snapshot = app.store.snapshot();
      const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === imported.transcript.id);
      assert.notEqual(transcript, undefined);
      assert.equal(transcript!.sources[0].passages.length, 21, "every paragraph is one stored passage");

      const reply = await send(app.origin, { path: "/search?q=quokka" });
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      const passagesGroup = page.group("Passages");
      assert.notEqual(passagesGroup, undefined, "the Passages group is rendered");
      assert.equal(passagesGroup!.range, "Showing 1 of 1");
      const hit = passagesGroup!.rows[0];
      const source = transcript!.sources[0];
      assert.deepEqual(
        [hit.meetingId, hit.transcriptId, hit.sourceId, hit.passageId],
        [meeting.id, imported.transcript.id, source.id, source.passages[20].id],
        "the row states the meeting, transcript, source and passage it shows",
      );
      assert.equal(hit.field("Source")?.text, source.filename, "the source filename is displayed");
      assert.equal(hit.field("Excerpt")?.text, source.passages[20].text, "the displayed excerpt is the passage text");
      const linked = hit.field("Source")?.links ?? [];
      assert.equal(linked.length, 1, "the matching passage row links the reader");
      const href = linked[0].href;
      const { path, fragment } = splitLink(app.origin, "/search", href);
      assert.ok(path.endsWith("/page/2"), `the link names reader page two, not ${path}`);
      const reader = await get(app.origin, href);
      assert.equal(reader.status, 200, "the reader serves the linked page");
      const anchor = decodeURIComponent(fragment);
      const rows = renderedPassages(reader.body).filter((row) => row.anchor === anchor);
      assert.equal(rows.length, 1, `the fragment ${anchor} targets exactly one passage row`);
      assert.equal(rows[0].text, "Quokka appears once here.", "the target row is the matching passage");
    } finally {
      await app.close();
    }
  });

  it("batches once per source triple and keeps the selector's ranked order", () => {
    // A hand-built snapshot: two meetings, three sources, interleaved ranked
    // hits and one passage id shared by two sources.
    const snapshot = {
      clients: [{ id: "client-1", name: "C" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "E" }],
      projects: [],
      tasks: [],
      items: [],
      meetings: [
        { id: "meeting-1", clientId: "client-1", engagementId: "engagement-1", title: "M1 <one>", date: "2026-01-01", notes: "" },
        { id: "meeting-2", clientId: "client-1", engagementId: "engagement-1", title: "M2 & two", date: "2026-01-02", notes: "" },
      ],
      transcripts: [
        {
          id: "transcript-1",
          meetingId: "meeting-1",
          sources: [
            { id: "source-1", filename: "a <first>.txt", format: "txt", passages: [{ id: "p.1", text: "one" }] },
            { id: "source-2", filename: "b & second.txt", format: "txt", passages: [{ id: "p.1", text: "two" }] },
          ],
        },
        {
          id: "transcript-2",
          meetingId: "meeting-2",
          sources: [{ id: "source-3", filename: "c third.txt", format: "txt", passages: [{ id: "p.1", text: "three" }] }],
        },
      ],
    } as unknown as Snapshot;
    const hits: WorkspaceSearchPassageHit[] = [
      {
        id: "p.1",
        title: "a <first>.txt",
        meetingId: "meeting-1",
        meetingTitle: "M1 <one>",
        transcriptId: "transcript-1",
        sourceId: "source-1",
        excerpt: "…one…",
        client: "C",
      },
      {
        id: "p.1",
        title: "c third.txt",
        meetingId: "meeting-2",
        meetingTitle: "M2 & two",
        transcriptId: "transcript-2",
        sourceId: "source-3",
        excerpt: "…three…",
      },
      {
        id: "p.1",
        title: "b & second.txt",
        meetingId: "meeting-1",
        meetingTitle: "M1 <one>",
        transcriptId: "transcript-1",
        sourceId: "source-2",
        excerpt: "…two <b>&amp; 'quoted'…",
        client: "C & <co>",
        engagement: "E <eng> & eng",
        project: "P <proj> & proj",
      },
      {
        id: "p.1",
        title: "a <first>.txt",
        meetingId: "meeting-1",
        meetingTitle: "M1 <one>",
        transcriptId: "transcript-1",
        sourceId: "source-1",
        excerpt: "…one again…",
      },
    ];
    const calls: { meetingId: string; transcriptId: string; sourceId: string; ids: readonly string[] }[] = [];
    const lookup = (
      _snapshot: Snapshot,
      meetingId: string,
      transcriptId: string,
      sourceId: string,
      ids: readonly string[],
    ): ReadonlyMap<string, string> => {
      calls.push({ meetingId, transcriptId, sourceId, ids });
      const map = new Map<string, string>();
      // The middle triple is deliberately omitted: that hit renders as text.
      if (sourceId === "source-2") return map;
      map.set(ids[0], `/reader/${sourceId}#${encodeURIComponent(`passage-${sourceId}`)}`);
      return map;
    };
    const section = renderSearchPassages(snapshot, { total: 4, hits }, lookup);
    assert.equal(calls.length, 3, "one batch per distinct triple");
    assert.deepEqual(
      calls.map((call) => [call.meetingId, call.transcriptId, call.sourceId]),
      [
        ["meeting-1", "transcript-1", "source-1"],
        ["meeting-2", "transcript-2", "source-3"],
        ["meeting-1", "transcript-1", "source-2"],
      ],
      "triples are batched once each, in first-seen order",
    );
    assert.equal(calls.find((call) => call.sourceId === "source-1")!.ids.length, 2, "the repeated source is one batch");
    assert.equal(calls.find((call) => call.sourceId === "source-3")!.ids.length, 1);
    const read = readSearch(section);
    const passages = read.group("Passages");
    assert.notEqual(passages, undefined, "the standalone section is read as its own document");
    const rows = passages!.rows;
    assert.equal(rows.length, 4, "every ranked hit is a row");
    assert.deepEqual(rows.map((row) => row.field("Meeting")?.text), ["M1 <one>", "M2 & two", "M1 <one>", "M1 <one>"]);
    assert.deepEqual(rows.map((row) => row.field("Excerpt")?.text), [
      "…one…",
      "…three…",
      "…two <b>&amp; 'quoted'…",
      "…one again…",
    ]);
    assert.deepEqual(
      rows.map((row) => [row.meetingId, row.transcriptId, row.sourceId, row.passageId]),
      [
        ["meeting-1", "transcript-1", "source-1", "p.1"],
        ["meeting-2", "transcript-2", "source-3", "p.1"],
        ["meeting-1", "transcript-1", "source-2", "p.1"],
        ["meeting-1", "transcript-1", "source-1", "p.1"],
      ],
      "each row is identified by all four stored ids",
    );
    assert.equal(rows[0].field("Source")?.links[0]?.href, "/reader/source-1#passage-source-1");
    assert.equal(rows[1].field("Source")?.links[0]?.href, "/reader/source-3#passage-source-3");
    assert.equal(rows[2].links.length, 0, "the unresolved row offers no destination");
    assert.equal(rows[2].field("Source")?.text, "b & second.txt", "the unlinked filename is still displayed");
    assert.ok(rows[2].outer.includes("b &amp; second.txt"), "the unlinked filename is still escaped text");
    assert.ok(rows[2].outer.includes('data-field-value="Source"'), "the filename is still marked as the source value");
    assert.ok(!rows[2].field("Source")!.markup.includes("field-label"), "the unresolved row shows no visible label");
    assert.ok(
      rows[2].element.text.startsWith("b & second.txt"),
      "the unresolved row shows the filename first, with no Source label before it",
    );
    assert.ok(
      rows[0].element.text.startsWith("Source a <first>.txt"),
      "the resolved row keeps its visible Source label before the filename",
    );
    assert.equal(rows[2].field("Client")?.text, "C & <co>", "the unlinked row's client is escaped text");
    assert.equal(rows[2].field("Engagement")?.text, "E <eng> & eng");
    assert.equal(rows[2].field("Project")?.text, "P <proj> & proj");
    assert.equal(rows[2].field("Excerpt")?.text, "…two <b>&amp; 'quoted'…", "the exact excerpt survives escaping");
    for (const markup of ["C &amp; &lt;co&gt;", "E &lt;eng&gt; &amp; eng", "P &lt;proj&gt; &amp; proj"]) {
      assert.ok(rows[2].outer.includes(markup), `the unlinked row carries ${markup}`);
    }
    assert.ok(rows[2].outer.includes(escapeHtml("…two <b>&amp; 'quoted'…")), "the excerpt is escaped into the row");
    assert.ok(!rows[2].outer.includes("<b>"), "raw excerpt markup never reaches the row");
    assert.ok(!rows[2].outer.includes("<co>"), "raw ancestor markup never reaches the row");
    assert.equal(rows[3].field("Source")?.links[0]?.href, "/reader/source-1#passage-source-1", "the shared id keeps its own link");
    assert.ok(rows[0].outer.includes("a &lt;first&gt;.txt"), "the filename is escaped");
    assert.equal(passages!.range, "Showing 4 of 4");
  });

  it("never reads an original file and takes exactly one snapshot", async () => {
    const store = await openStore(tempDir());
    let snapshotCalls = 0;
    let originalAccess = 0;
    const counted = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "snapshot") {
          return () => {
            snapshotCalls += 1;
            return target.snapshot();
          };
        }
        if (property === "originalFiles" || property === "runExclusive" || property === "readSource") {
          return () => {
            originalAccess += 1;
            throw new Error("Search must not read an original file");
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Store;
    const app = await running({ store: counted });
    try {
      const client = await store.createClient({ name: "Quiet" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Quiet work" });
      const meeting = await store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Quiet meeting",
        date: "2026-09-10",
        notes: "Notes.",
      });
      await transcriptService(store).importTranscript(
        { kind: "paste", text: "Hushed words in the record." },
        { meetingId: meeting.id },
      );
      const reply = await send(app.origin, { path: "/search?q=hushed" });
      assert.equal(reply.status, 200, reply.body);
      const passages = readSearch(reply.body).group("Passages");
      assert.notEqual(passages, undefined, "the passage result is rendered");
      assert.equal(passages!.rows.length, 1);
      assert.equal(snapshotCalls, 1, "the route reads one snapshot");
      assert.equal(originalAccess, 0, "no original file is read");
    } finally {
      await app.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Dispatch, guards and the read-only boundary
// ---------------------------------------------------------------------------

describe("search: dispatch and query ownership", () => {
  /** One recording handler: what it was given, and a fixed page it answers. */
  function recording(seen: RouteRequest[]): Routes["home"]["get"] {
    return {
      method: "GET",
      render(request) {
        seen.push(request);
        return { html: "<p>handled</p>", headers: {} };
      },
    };
  }

  it("gives the registered /search slot precedence and attaches the query once", async () => {
    const seen: RouteRequest[] = [];
    const extension: RouteRequest[] = [];
    const routes = (): Routes => ({
      home: { get: recording([]) },
      health: { get: recording([]) },
      workspaceGets: { "/search": { get: recording(seen) as never } },
      hierarchy: {
        match: (path: string) => (path === "/search" ? path : null),
        route: () => recording(extension),
      },
    });
    const app = await running({ routes });
    try {
      const reply = await send(app.origin, { path: "/search?q=a?b&q=c" });
      assert.equal(reply.status, 200, reply.body);
      assert.equal(extension.length, 0, "the extension never receives the fixed path");
      assert.equal(seen.length, 1, "the fixed handler runs once");
      const request = seen[0];
      assert.equal(request.path, "/search", "the path is query-free");
      assert.deepEqual(request.form, {}, "a GET carries an empty form");
      assert.equal(request.file, null, "a GET carries no file");
      assert.deepEqual([...(request.query ?? [])], [["q", "a?b"], ["q", "c"]], "the whole suffix decodes once");
      assert.deepEqual(reply.body, "<p>handled</p>");
    } finally {
      await app.close();
    }
  });

  it("falls through to the extension, with no query, when the slot is omitted", async () => {
    const seen: RouteRequest[] = [];
    const routes = (): Routes => ({
      home: { get: recording([]) },
      health: { get: recording([]) },
      hierarchy: {
        match: (path: string) => (path === "/search" ? path : null),
        route: () => recording(seen),
      },
    });
    const app = await running({ routes });
    try {
      const reply = await send(app.origin, { path: "/search?q=a?b&q=c" });
      assert.equal(reply.status, 200, reply.body);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].path, "/search");
      assert.equal(seen[0].query, undefined, "an extension route never receives a query");
      assert.deepEqual(seen[0].form, {});
      assert.equal(seen[0].file, null);
    } finally {
      await app.close();
    }
  });

  it("keeps the Due double-mark behaviour and a custom Home's absent query", async () => {
    const due: RouteRequest[] = [];
    const home: RouteRequest[] = [];
    const routes = (): Routes => ({
      home: { get: recording(home) },
      health: { get: recording([]) },
      due: { get: recording(due) as never },
    });
    const app = await running({ routes });
    try {
      const dueReply = await send(app.origin, { path: "/due??owner=x" });
      assert.equal(dueReply.status, 200, dueReply.body);
      assert.deepEqual([...(due[0].query ?? [])], [["?owner", "x"]], "the second mark stays in the key");
      const homeReply = await send(app.origin, { path: "/?q=x" });
      assert.equal(homeReply.status, 200, homeReply.body);
      assert.equal(home[0].query, undefined, "Home never receives a query");
      assert.equal(home[0].path, "/");
    } finally {
      await app.close();
    }
  });
});

describe("search: the production guards", () => {
  it("refuses a POST with 405 and Allow: GET, and keeps the other guards' precedence", async () => {
    const app = await running();
    try {
      const refused = await send(app.origin, { method: "POST", path: "/search", body: "q=x" });
      assert.equal(refused.status, 405);
      assert.equal(refused.headers["allow"], "GET");

      const noOrigin = await send(app.origin, { method: "POST", path: "/search", body: "q=x", omitOrigin: true });
      assert.equal(noOrigin.status, 403, "a POST without Origin is refused before dispatch");

      const wrongType = await send(app.origin, {
        method: "POST",
        path: "/search",
        body: "q=x",
        headers: { "content-type": "application/json" },
      });
      assert.equal(wrongType.status, 415);

      const overBody = "q=" + "x".repeat(16 * 1024 - 2) + "y";
      assert.ok(Buffer.byteLength(overBody) > 16 * 1024, "the body is one byte past the limit");
      const tooLarge = await send(app.origin, { method: "POST", path: "/search", body: overBody });
      assert.equal(tooLarge.status, 413, "a body past the ordinary limit is refused");

      const atLimit = "q=" + "x".repeat(16 * 1024 - 2);
      assert.equal(Buffer.byteLength(atLimit), 16 * 1024);
      const exact = await send(app.origin, { method: "POST", path: "/search", body: atLimit });
      assert.equal(exact.status, 405, "a body at the limit reaches the method refusal");
    } finally {
      await app.close();
    }
  });

  it("answers 404 for the trailing-slash spelling and leaves the workspace untouched", async () => {
    const app = await running();
    try {
      const seeded = await seedAmpersand(app.store);
      const trailing = await send(app.origin, { path: "/search/" });
      assert.equal(trailing.status, 404, "the exact path never normalises a trailing slash");

      // A seeded transcript gives the followed-passage step a real source; it
      // is seeded before the bytes are captured so the capture is the settled
      // workspace the reads below must leave untouched.
      const meeting = await app.store.createMeeting({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Hushed meeting",
        date: "2026-09-11",
        notes: "Notes.",
      });
      await transcriptService(app.store).importTranscript(
        { kind: "paste", text: "Hushed words about nothing in particular." },
        { meetingId: meeting.id },
      );
      const workspace = join(app.directory, "workspace.json");
      const beforeBytes = readFileSync(workspace);
      const beforeActivity = JSON.stringify(app.store.snapshot().activity ?? []);

      const blank = await send(app.origin, { path: "/search" });
      assert.equal(blank.status, 200);
      const matching = await send(app.origin, { path: "/search?q=A%26B" });
      assert.equal(matching.status, 200);
      const missing = await send(app.origin, { path: "/search?q=nothingmatcheshere" });
      assert.equal(missing.status, 200);
      assert.equal(readSearch(missing.body).noResults, SEARCH_NO_RESULTS);
      const passage = await send(app.origin, { path: "/search?q=hushed" });
      assert.equal(passage.status, 200);
      const passages = readSearch(passage.body).group("Passages");
      assert.notEqual(passages, undefined, "the followed search has a passage result");
      const passageLink = passages!.rows[0].field("Source")?.links[0];
      assert.notEqual(passageLink, undefined, "the passage row links its source");
      const reader = await get(app.origin, passageLink!.href);
      assert.equal(reader.status, 200, `${passageLink!.href} is served`);
      const anchor = decodeURIComponent(splitLink(app.origin, "/search", passageLink!.href).fragment);
      assert.equal(renderedPassages(reader.body).filter((row) => row.anchor === anchor).length, 1);

      const links = readSearch(matching.body).resultLinks.map((entry) => entry.href);
      assert.deepEqual(links.sort(), [`/clients/${seeded.clientId}`, `/tasks/${seeded.taskId}`].sort());
      for (const href of links) {
        const reply = await get(app.origin, href);
        assert.equal(reply.status, 200, `${href} is served`);
      }

      assert.deepEqual(readFileSync(workspace), beforeBytes, "workspace.json bytes are unchanged");
      assert.equal(JSON.stringify(app.store.snapshot().activity ?? []), beforeActivity, "the journal is unchanged");
    } finally {
      await app.close();
    }
  });
});

describe("search: the page renderer", () => {
  it("renders the guidance and the no-results sentence from a snapshot without a query", async () => {
    const store = await openStore(tempDir());
    try {
      const page = renderSearchPage(store.snapshot());
      assert.equal(readSearch(page.html).prompt, SEARCH_PROMPT);
      assert.deepEqual(readSearch(page.html).headings, []);
      const missing = renderSearchPage(store.snapshot(), new URLSearchParams("q=nothing"));
      assert.equal(readSearch(missing.html).noResults, SEARCH_NO_RESULTS);
    } finally {
      await store.close();
    }
  });
});
