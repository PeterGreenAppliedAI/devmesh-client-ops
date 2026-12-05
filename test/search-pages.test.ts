/**
 * The Search destination: one fixed, GET-only workspace route served through
 * the production route table, its form, its seven ranked groups and its passage
 * links, exercised over real loopback HTTP against a temporary on-disk store.
 *
 * Every assertion reads the served document: the shared shell, the labelled
 * native GET form, each group's heading, count line and rows in the selector's
 * own order. Passage rows are followed to the transcript reader, so a Search
 * link is only accepted when the reader serves the anchor it names. The
 * read-only boundary is checked by comparing `workspace.json` bytes and the
 * activity journal before and after the search requests.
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

/** One rendered group: its heading, its count line and its row markup. */
interface Group {
  readonly heading: string;
  readonly range: string;
  readonly rows: readonly string[];
}

/** Every result section of the page, in document order. */
function groupsOf(body: string): Group[] {
  const main = mainOf(body);
  const groups: Group[] = [];
  for (const match of main.matchAll(/<section class="section search-group">([\s\S]*?)<\/section>/g)) {
    const inner = match[1];
    const heading = /<h2>([\s\S]*?)<\/h2>/.exec(inner);
    const range = /<p class="range">([\s\S]*?)<\/p>/.exec(inner);
    assert.notEqual(heading, null, "a group has a heading");
    assert.notEqual(range, null, "a group has a count line");
    const rows = [...inner.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)].map((row) => row[1]);
    groups.push({ heading: unescapeHtml(heading![1]), range: unescapeHtml(range![1]), rows });
  }
  return groups;
}

/** Every `href` inside the result sections, in document order. */
function resultHrefs(body: string): string[] {
  return groupsOf(body).flatMap((group) =>
    group.rows.flatMap((row) => [...row.matchAll(/href="([^"]*)"/g)].map((match) => unescapeHtml(match[1]))),
  );
}

/** One row's links, as `{href, text}` pairs. */
function rowLinks(row: string): { href: string; text: string }[] {
  return [...row.matchAll(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((match) => ({
    href: unescapeHtml(match[1]),
    text: unescapeHtml(match[2].replace(/<[^>]*>/g, "")),
  }));
}

/** The visible text of one labelled field inside a row. */
function fieldOf(row: string, label: string): string {
  const at = row.indexOf(`<span class="field-label">${escapeHtml(label)}</span>`);
  assert.ok(at >= 0, `the row has the ${label} field`);
  const value = /<span class="field-value">([\s\S]*?)<\/span>/.exec(row.slice(at));
  assert.ok(value !== null, `the ${label} field has a value`);
  return unescapeHtml(value![1].replace(/<[^>]*>/g, ""));
}

/** The page's one form: its action, method, input value, label and submit button. */
function formOf(document: string): {
  action: string;
  method: string;
  value: string;
  button: string;
  label: string;
  labelFor: string;
} {
  const form = /<form([^>]*)>([\s\S]*?)<\/form>/.exec(document);
  assert.notEqual(form, null, "the page has a form");
  const method = /\smethod="([^"]*)"/.exec(form![1]);
  const action = /\saction="([^"]*)"/.exec(form![1]);
  const input = /<input([^>]*)>/.exec(form![2]);
  const value = input === null ? null : /\svalue="([^"]*)"/.exec(input[1]);
  const label = /<label for="([^"]*)">([\s\S]*?)<\/label>/.exec(form![2]);
  const button = /<button type="submit">([\s\S]*?)<\/button>/.exec(form![2]);
  assert.notEqual(label, null, "the form's label is rendered");
  assert.notEqual(button, null, "the form has a submit button");
  return {
    action: unescapeHtml(action![1]),
    method: method![1].toLowerCase(),
    value: value === null ? "" : unescapeHtml(value[1]),
    button: unescapeHtml(button![1]),
    label: unescapeHtml(label![2]),
    labelFor: unescapeHtml(label![1]),
  };
}

/** The title links of one rendered group's rows, in order. */
function groupLinks(group: Group): { href: string; text: string }[] {
  return group.rows.map((row) => {
    const links = rowLinks(row);
    assert.ok(links.length >= 1, "the row links its own record");
    return links[0];
  });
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
      assert.match(reply.body, /<a class="skip-link ui-link" href="#main">Skip to main content<\/a>/);
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      const form = formOf(reply.body);
      assert.equal(form.action, "/search", "the form targets /search");
      assert.equal(form.method, "get", "the form is a native GET");
      assert.equal(form.label, "Search the workspace");
      assert.equal(form.labelFor, "search-q");
      assert.match(reply.body, /<input type="text" id="search-q" name="q" value="">/);
      assert.equal(form.button, "Search");
      assert.ok(mainOf(reply.body).includes(SEARCH_PROMPT), "the initial guidance is shown");
      assert.deepEqual(groupsOf(reply.body), [], "no result section is rendered");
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
      const form = formOf(reply.body);
      assert.equal(form.value, "  ", "the first value is retained verbatim");
      assert.ok(mainOf(reply.body).includes(SEARCH_PROMPT), "blank input shows the guidance");
      assert.deepEqual(groupsOf(reply.body), [], "no result section is rendered");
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
      assert.equal(formOf(reply.body).value, "A&B", "the decoded first value fills the input");
      const groups = groupsOf(reply.body);
      assert.deepEqual(groups.map((group) => group.heading), ["Clients", "Tasks"], "only matching families show");
      assert.equal(groups[0].range, "Showing 1 of 1");
      assert.equal(groups[1].range, "Showing 1 of 1");
      assert.deepEqual(rowLinks(groups[0].rows[0]), [{ href: `/clients/${seeded.clientId}`, text: "A&B <West>" }]);
      assert.deepEqual(rowLinks(groups[1].rows[0]), [{ href: `/tasks/${seeded.taskId}`, text: "A&B" }]);
      assert.equal(fieldOf(groups[1].rows[0], "Client"), "A&B <West>");
      assert.equal(fieldOf(groups[1].rows[0], "Engagement"), "Delivery");
      assert.ok(mainOf(reply.body).includes("A&amp;B &lt;West&gt;"), "names are escaped literally");
      assert.ok(!mainOf(reply.body).includes("A&B <West>"), "raw markup never reaches the document");
      assert.ok(!mainOf(reply.body).includes(seeded.archivedTaskId), "the archived task is absent");
      assert.deepEqual(
        resultHrefs(reply.body).sort(),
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
      const form = formOf(reply.body);
      assert.equal(form.value, "A%26B", "the once-decoded value is retained and escaped");
      assert.equal(form.method, "get");
      assert.equal(form.button, "Search");
      assert.ok(mainOf(reply.body).includes(SEARCH_NO_RESULTS), "the exact no-results sentence is shown");
      assert.ok(!mainOf(reply.body).includes(SEARCH_PROMPT), "the initial guidance is not shown");
      assert.deepEqual(groupsOf(reply.body), [], "zero total matches renders no section");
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
      const groups = groupsOf(reply.body);
      assert.deepEqual(
        groups.map((group) => group.heading),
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
        assert.equal(group.range, `Showing ${source.hits.length} of ${source.total}`, `${group.heading} count`);
        assert.equal(group.rows.length, source.hits.length, `${group.heading} rows`);
      }
      const prefixes = ["/clients/", "/engagements/", "/projects/", "/tasks/", "/items/", "/meetings/"];
      for (const [index, prefix] of prefixes.entries()) {
        const source = expected[index];
        const links = groupLinks(groups[index]);
        assert.equal(links.length, source.hits.length, `${groups[index].heading} has one title link per hit`);
        for (const [hitIndex, hit] of source.hits.entries()) {
          assert.equal(links[hitIndex].href, `${prefix}${encodeURIComponent(hit.id)}`);
          assert.equal(links[hitIndex].text, hit.title);
        }
      }
      assert.ok(groupLinks(groups[4])[0].href.startsWith("/items/"), "work items link their own family");
      const passage = selected.passages.hits[0];
      assert.notEqual(passage, undefined);
      const passageRow = groups[6].rows[0];
      assert.equal(fieldOf(passageRow, "Meeting"), passage!.meetingTitle);
      assert.ok(passageRow.includes(escapeHtml(passage!.excerpt)), "the exact excerpt is escaped into the row");
      assert.equal(rowLinks(passageRow)[0].text, passage!.title);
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
      const tasks = groupsOf(reply.body).find((group) => group.heading === "Tasks");
      assert.notEqual(tasks, undefined, "the Tasks group is rendered");
      assert.equal(tasks!.range, "Showing 20 of 21");
      const selected = selectWorkspaceSearch(app.store.snapshot(), "Bulk");
      assert.equal(selected.tasks.total, 21, "the selector counts every eligible match");
      assert.deepEqual(
        groupLinks(tasks!).map((entry) => entry.href),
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
      const passagesGroup = groupsOf(reply.body).find((group) => group.heading === "Passages");
      assert.notEqual(passagesGroup, undefined, "the Passages group is rendered");
      assert.equal(passagesGroup!.range, "Showing 1 of 1");
      const linked = rowLinks(passagesGroup!.rows[0]);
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
    const rows = [...section.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)].map((row) => row[1]);
    assert.equal(rows.length, 4, "every ranked hit is a row");
    assert.deepEqual(rows.map((row) => fieldOf(row, "Meeting")), ["M1 <one>", "M2 & two", "M1 <one>", "M1 <one>"]);
    assert.deepEqual(rows.map((row) => fieldOf(row, "Excerpt")), [
      "…one…",
      "…three…",
      "…two <b>&amp; 'quoted'…",
      "…one again…",
    ]);
    assert.equal(rowLinks(rows[0])[0].href, "/reader/source-1#passage-source-1");
    assert.equal(rowLinks(rows[1])[0].href, "/reader/source-3#passage-source-3");
    assert.equal(rowLinks(rows[2]).length, 0, "the unlinked row is plain text");
    assert.ok(rows[2].includes("b &amp; second.txt"), "the unlinked filename is still escaped text");
    assert.equal(fieldOf(rows[2], "Client"), "C & <co>", "the unlinked row's client is escaped text");
    assert.equal(fieldOf(rows[2], "Engagement"), "E <eng> & eng");
    assert.equal(fieldOf(rows[2], "Project"), "P <proj> & proj");
    assert.equal(fieldOf(rows[2], "Excerpt"), "…two <b>&amp; 'quoted'…", "the exact excerpt survives escaping");
    for (const markup of ["C &amp; &lt;co&gt;", "E &lt;eng&gt; &amp; eng", "P &lt;proj&gt; &amp; proj"]) {
      assert.ok(rows[2].includes(markup), `the unlinked row carries ${markup}`);
    }
    assert.ok(rows[2].includes(escapeHtml("…two <b>&amp; 'quoted'…")), "the excerpt is escaped into the row");
    assert.ok(!rows[2].includes("<b>"), "raw excerpt markup never reaches the row");
    assert.ok(!rows[2].includes("<co>"), "raw ancestor markup never reaches the row");
    assert.equal(rowLinks(rows[3])[0].href, "/reader/source-1#passage-source-1", "the shared id keeps its own link");
    assert.ok(rows[0].includes("a &lt;first&gt;.txt"), "the filename is escaped");
    assert.ok(section.includes("<h2>Passages</h2>"));
    assert.ok(section.includes('<p class="range">Showing 4 of 4</p>'));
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
      const passages = groupsOf(reply.body).find((group) => group.heading === "Passages");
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
      assert.ok(mainOf(missing.body).includes(SEARCH_NO_RESULTS));
      const passage = await send(app.origin, { path: "/search?q=hushed" });
      assert.equal(passage.status, 200);
      const passages = groupsOf(passage.body).find((group) => group.heading === "Passages");
      assert.notEqual(passages, undefined, "the followed search has a passage result");
      const passageLink = rowLinks(passages!.rows[0])[0];
      assert.notEqual(passageLink, undefined, "the passage row links its source");
      const reader = await get(app.origin, passageLink.href);
      assert.equal(reader.status, 200, `${passageLink.href} is served`);
      const anchor = decodeURIComponent(splitLink(app.origin, "/search", passageLink.href).fragment);
      assert.equal(renderedPassages(reader.body).filter((row) => row.anchor === anchor).length, 1);

      const links = resultHrefs(matching.body);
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
      assert.ok(page.body!.includes(SEARCH_PROMPT));
      assert.deepEqual(groupsOf(page.html), []);
      const missing = renderSearchPage(store.snapshot(), new URLSearchParams("q=nothing"));
      assert.ok(missing.body!.includes(SEARCH_NO_RESULTS));
    } finally {
      await store.close();
    }
  });
});
