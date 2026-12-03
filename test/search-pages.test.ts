/**
 * The Search page: its fixed `/search` route, query delivery, seven result
 * groups, passage bookmarks, navigation link and read-only behaviour,
 * exercised over real loopback HTTP against temporary on-disk stores.
 *
 * Every link and form action is read from rendered markup and sent back
 * unchanged, so a misdirected href fails the test instead of being papered
 * over. Result rows are read inside `<main>` and inside their own group, so a
 * navigation link can never satisfy a result assertion.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { PAGE_HEADERS } from "../src/html.ts";
import { startServer, type Route, type Routes } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";
import {
  get,
  parseForm,
  renderedPassages,
  sectionOf,
  splitLink,
  unescapeHtml,
} from "./fixtures/transcript-http.ts";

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

/** One request with the canonical Host header; a POST may omit Origin or set a type. */
function request(
  base: string,
  path: string,
  options: { method?: "GET" | "POST"; body?: string; origin?: string | null; contentType?: string | null } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.body ?? "";
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  const origin = options.origin === undefined ? (method === "POST" ? url.origin : null) : options.origin;
  if (origin !== null) headers.origin = origin;
  const contentType = options.contentType === undefined ? "application/x-www-form-urlencoded" : options.contentType;
  if (method === "POST" && contentType !== null) headers["content-type"] = contentType;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false },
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

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(existing?: Store): Promise<Running> {
  const store = existing ?? (await openStore(tempDir()));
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

// ---------------------------------------------------------------------------
// Page reading
// ---------------------------------------------------------------------------

function mainContentOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark is closed");
  return body.slice(start, end);
}

/** One result group's markup, from its heading to its section's closing tag. */
function groupOf(main: string, title: string): string {
  const inner = sectionOf(main, title);
  assert.notEqual(inner, "", `the page has the ${title} group`);
  return inner;
}

/** One group's headings-adjacent rows, each a list item, in rendered order. */
function rowsOf(fragment: string): string[] {
  return [...fragment.matchAll(/<li class="due-row">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

/** The visible text of one labelled field inside a row, unescaped, tags stripped. */
function fieldOf(row: string, label: string): string {
  const at = row.indexOf(`<span class="field-label">${label}</span>`);
  assert.ok(at >= 0, `the row has the ${label} field`);
  const value = /<span class="field-value">([\s\S]*?)<\/span>/.exec(row.slice(at));
  assert.ok(value !== null, `the ${label} field has a value`);
  return unescapeHtml(value[1]!.replace(/<[^>]*>/g, ""));
}

/** The visible text and target of a row's first link. */
function linkOf(row: string): { href: string; text: string } {
  const match = /<a href="([^"]*)">([\s\S]*?)<\/a>/.exec(row);
  assert.ok(match !== null, "the row links its title");
  return { href: unescapeHtml(match[1]!), text: unescapeHtml(match[2]!) };
}

/** Every primary navigation presentation, each as its links in order. */
function allNavs(body: string): { href: string; label: string; current: boolean }[][] {
  const navs = [...body.matchAll(/<nav class="primary-nav" aria-label="Primary">([\s\S]*?)<\/nav>/g)];
  assert.ok(navs.length >= 2, "both the phone menu and the sidebar carry navigation");
  return navs.map((nav) =>
    [...nav[1]!.matchAll(/<li><a href="([^"]*)"([^>]*)>([^<]*)<\/a><\/li>/g)].map((m) => ({
      href: unescapeHtml(m[1]!),
      label: unescapeHtml(m[3]!),
      current: m[2]!.includes('aria-current="page"'),
    })),
  );
}

/** Submit the page's rendered GET form with one control value, as a browser would. */
function submitSearch(base: string, document: string, value: string): Promise<Reply> {
  const form = parseForm(document);
  assert.equal(form.method, "get", "the search form is a GET form");
  const query = new URLSearchParams();
  for (const [name, control] of form.controls) {
    assert.ok(control.enabled, `the ${name} control is usable`);
    query.set(name, name === "q" ? value : control.value);
  }
  return request(base, `${form.action}?${query.toString()}`);
}

/** The base passage anchor from the stored ids, four lowercase hex per UTF-16 unit. */
function baseAnchor(sourceId: string, passageId: string): string {
  const unitHex = (value: string): string => {
    let hex = "";
    for (let index = 0; index < value.length; index += 1) hex += value.charCodeAt(index).toString(16).padStart(4, "0");
    return hex;
  };
  return `passage-${unitHex(sourceId)}-${unitHex(passageId)}`;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Blue {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly passageId: string;
}

/** The six Blue records with their specified ancestry and one pasted transcript. */
async function seedBlue(store: Store): Promise<Blue> {
  const client = await store.createClient({ name: "Blue Client" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Blue Engagement" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Blue Project" });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Blue Task",
  });
  await store.createItem({ clientId: client.id, engagementId: engagement.id, kind: "follow_up", title: "Blue Item" });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Blue Meeting",
    date: "2026-05-05",
  });
  const imported = await transcriptService(store).importTranscript(
    { kind: "paste", text: "A BLUE\tplan was agreed." },
    { meetingId: meeting.id },
  );
  const snapshot = store.snapshot();
  const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === imported.transcript.id)!;
  return {
    meetingId: meeting.id,
    transcriptId: transcript.id,
    sourceId: transcript.sources[0]!.id,
    passageId: transcript.sources[0]!.passages[0]!.id,
  };
}

const BLUE_HEADINGS = ["Clients", "Engagements", "Projects", "Tasks", "Work items", "Meetings", "Transcript passages"];

// ---------------------------------------------------------------------------
// The acceptance cases
// ---------------------------------------------------------------------------

describe("search page: the fixed /search route and its states", () => {
  it("is reached from the home page's own Search link, serves the form and shows the blank prompt", async () => {
    const server = await running();
    try {
      const home = await get(server.origin, "/");
      assert.equal(home.status, 200);
      const navs = allNavs(home.body);
      for (const nav of navs) {
        const links = nav.filter((entry) => entry.href === "/search");
        assert.equal(links.length, 1, "one Search link per primary menu");
        assert.equal(links[0]!.label, "Search");
        assert.equal(links[0]!.current, false, "Search is not current on the home page");
      }
      const searchLink = navs[0]!.find((entry) => entry.href === "/search")!;
      const page = await get(server.origin, searchLink.href);
      assert.equal(page.status, 200);
      for (const [name, value] of Object.entries(PAGE_HEADERS)) {
        assert.equal(page.headers[name.toLowerCase()], value, `the response carries ${name}`);
      }
      assert.match(page.body, /<a class="skip-link" href="#main">/);
      assert.equal([...page.body.matchAll(/<h1>Search<\/h1>/g)].length, 1, "one main heading");
      const main = mainContentOf(page.body);
      assert.match(main, /Enter a word or phrase to search the workspace\./);
      assert.equal([...main.matchAll(/<section>/g)].length, 0, "no result groups");
      // The global location carries only Search.
      const location = /<header class="location">([\s\S]*?)<\/header>/.exec(page.body)![1]!;
      assert.equal(unescapeHtml(location.replace(/<[^>]*>/g, "")), "Search");
      for (const nav of allNavs(page.body)) {
        assert.equal(nav.filter((entry) => entry.href === "/search" && entry.current).length, 1, "Search is current here");
      }
      const form = parseForm(page.body);
      assert.equal(form.method, "get");
      assert.equal(form.action, "/search");
      assert.equal(form.controls.get("q")?.type, "search");
      assert.equal(form.controls.get("q")?.enabled, true);
      assert.match(main, /<label for="q">Search the workspace<\/label>/);
      assert.equal([...main.matchAll(/<button type="submit">Search<\/button>/g)].length, 1);
      assert.doesNotMatch(page.body, /<script/);
      assert.doesNotMatch(main, /method="post"/);

      for (const path of ["/search", "/search?q=", "/search?q=+%09+", "/search??q=anything"]) {
        const reply = await request(server.origin, path);
        assert.equal(reply.status, 200, path);
        const content = mainContentOf(reply.body);
        assert.match(content, /Enter a word or phrase to search the workspace\./, path);
        assert.equal([...content.matchAll(/<section>/g)].length, 0, `${path} has no groups`);
        assert.notEqual(parseForm(reply.body).action, "", `${path} keeps the form`);
      }
      const missing = await request(server.origin, "/search?q=unfindable");
      assert.match(mainContentOf(missing.body), /No matches found\./);
      assert.equal([...mainContentOf(missing.body).matchAll(/<section>/g)].length, 0);
      assert.equal(parseForm(missing.body).action, "/search");
    } finally {
      await server.close();
    }
  });

  it("marks Search current only on /search and keeps a client named Search current on its own page", async () => {
    const server = await running();
    try {
      await server.store.createClient({ name: "Search" });
      await server.store.createTask({
        clientId: (await server.store.createClient({ name: "Tasking" })).id,
        engagementId: (await server.store.createEngagement({
          clientId: server.store.snapshot().clients.find((c) => c.name === "Tasking")!.id,
          name: "Eng",
        })).id,
        title: "A task",
      });
      const paths = ["/", "/due", "/health", "/search", "/tasks/task-1"];
      for (const path of paths) {
        const reply = await request(server.origin, path);
        assert.equal(reply.status, 200, path);
        for (const nav of allNavs(reply.body)) {
          const links = nav.filter((entry) => entry.href === "/search");
          assert.equal(links.length, 1, `${path} has exactly one Search link`);
          assert.equal(links[0]!.label, "Search");
          const dueIndex = nav.findIndex((entry) => entry.href === "/due");
          assert.equal(nav[dueIndex + 1]!.href, "/search", "Search sits immediately after Due");
          assert.equal(links[0]!.current, path === "/search", `${path} marks Search ${path === "/search"}`);
        }
      }
      const client = await get(server.origin, "/clients/client-1");
      assert.match(client.body, /<h1>Search<\/h1>/);
      for (const nav of allNavs(client.body)) {
        const current = nav.filter((entry) => entry.current);
        assert.equal(current.length, 1, "one current link per menu");
        assert.equal(current[0]!.href, "/clients/client-1");
      }
    } finally {
      await server.close();
    }
  });
});

describe("search page: the seven groups over the Blue fixture", () => {
  it("renders each group once, links every record and follows each href to its detail page", async () => {
    const dir = tempDir();
    const server = await running(await openStore(dir));
    try {
      const blue = await seedBlue(server.store);
      const page = await submitSearch(server.origin, (await get(server.origin, "/search")).body, " bLuE ");
      assert.equal(page.status, 200);
      const form = parseForm(page.body);
      assert.equal(form.controls.get("q")?.value, " bLuE ", "the echoed value keeps its case and spaces");
      const main = mainContentOf(page.body);
      const headings = [...main.matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((m) => unescapeHtml(m[1]!));
      assert.deepEqual(headings, BLUE_HEADINGS);

      const expected = [
        ["Clients", "/clients/client-1", "Blue Client"],
        ["Engagements", "/engagements/engagement-1", "Blue Engagement"],
        ["Projects", "/projects/project-1", "Blue Project"],
        ["Tasks", "/tasks/task-1", "Blue Task"],
        ["Work items", "/items/item-1", "Blue Item"],
        ["Meetings", "/meetings/meeting-1", "Blue Meeting"],
      ] as const;
      for (const [heading, href, title] of expected) {
        const rows = rowsOf(groupOf(main, heading));
        assert.equal(rows.length, 1, `${heading} has one row`);
        const row = rows[0]!;
        assert.deepEqual(linkOf(row), { href, text: title }, heading);
        const detail = await request(server.origin, href);
        assert.equal(detail.status, 200, `${href} is readable`);
        assert.match(detail.body, new RegExp(`<h1>${title}</h1>`), `${href} is the ${title} page`);
      }
      const engagements = rowsOf(groupOf(main, "Engagements"))[0]!;
      assert.equal(fieldOf(engagements, "Client"), "Blue Client");
      const projects = rowsOf(groupOf(main, "Projects"))[0]!;
      assert.equal(fieldOf(projects, "Client"), "Blue Client");
      assert.equal(fieldOf(projects, "Engagement"), "Blue Engagement");
      const tasks = rowsOf(groupOf(main, "Tasks"))[0]!;
      assert.equal(fieldOf(tasks, "Client"), "Blue Client");
      assert.equal(fieldOf(tasks, "Engagement"), "Blue Engagement");
      assert.equal(fieldOf(tasks, "Project"), "Blue Project");
      const items = rowsOf(groupOf(main, "Work items"))[0]!;
      assert.equal(fieldOf(items, "Client"), "Blue Client");
      assert.equal(fieldOf(items, "Engagement"), "Blue Engagement");
      assert.equal(fieldOf(items, "Project"), "(no project)");
      const meetings = rowsOf(groupOf(main, "Meetings"))[0]!;
      assert.equal(fieldOf(meetings, "Project"), "Blue Project");
      assert.equal(fieldOf(rowsOf(groupOf(main, "Clients"))[0]!, "Name"), "Blue Client");

      const passageRows = rowsOf(groupOf(main, "Transcript passages"));
      assert.equal(passageRows.length, 1);
      const passage = passageRows[0]!;
      assert.equal(linkOf(passage).text, "Pasted text");
      assert.equal(fieldOf(passage, "Meeting"), "Blue Meeting");
      assert.equal(fieldOf(passage, "Client"), "Blue Client");
      assert.equal(fieldOf(passage, "Engagement"), "Blue Engagement");
      assert.equal(fieldOf(passage, "Project"), "Blue Project");
      assert.equal(fieldOf(passage, "Excerpt"), "A BLUE plan was agreed.");
      assert.equal(blue.passageId.length > 0, true);
      const { path, fragment } = splitLink(server.origin, "/search", linkOf(passage).href);
      assert.notEqual(fragment, "", "the passage link carries a fragment");
      const destination = await get(server.origin, path);
      assert.equal(destination.status, 200);
      const anchor = decodeURIComponent(fragment);
      assert.equal(renderedPassages(destination.body).filter((row) => row.anchor === anchor).length, 1);
    } finally {
      await server.close();
    }
  });

  it("links an overflowing source to page two and its own base anchor", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Solo" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Solo Eng" });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Solo Meeting",
        date: "2026-06-06",
      });
      const paragraphs = [...Array.from({ length: 20 }, (_unused, index) => `Ordinary ${String(index + 1).padStart(2, "0")}`), "Late Needle"];
      const imported = await transcriptService(server.store).importTranscript(
        { kind: "paste", text: paragraphs.join("\n\n") },
        { meetingId: meeting.id },
      );
      const snapshot = server.store.snapshot();
      const source = (snapshot.transcripts ?? []).find((t) => t.id === imported.transcript.id)!.sources[0]!;
      const needle = source.passages[paragraphs.length - 1]!;
      assert.equal(needle.text, "Late Needle");

      const page = await request(server.origin, "/search?q=late+needle");
      const main = mainContentOf(page.body);
      const headings = [...main.matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((m) => unescapeHtml(m[1]!));
      assert.deepEqual(headings, ["Transcript passages"]);
      const rows = rowsOf(groupOf(main, "Transcript passages"));
      assert.equal(rows.length, 1);
      assert.equal(fieldOf(rows[0]!, "Excerpt"), "Late Needle");
      const href = linkOf(rows[0]!).href;
      const anchor = baseAnchor(source.id, needle.id);
      assert.ok(href.endsWith(`/passages/page/2#${anchor}`), `the href ends in page two and the base anchor: ${href}`);
      const { path } = splitLink(server.origin, "/search", href);
      const destination = await get(server.origin, path);
      assert.equal(destination.status, 200);
      const target = renderedPassages(destination.body).filter((row) => row.anchor === anchor);
      assert.equal(target.length, 1, "the anchor targets exactly one row");
      assert.match(target[0]!.text, /Late Needle/);
    } finally {
      await server.close();
    }
  });
});

describe("search page: query decoding and escaping", () => {
  it("decodes the first q once and ignores every other key", async () => {
    const server = await running();
    try {
      for (const title of ["R&D + Ops", "R%26D", "Question?mark", 'Draft <x> & "Q"']) {
        await server.store.createTask({
          clientId: (await server.store.createClient({ name: `C ${title}` })).id,
          engagementId: (await server.store.createEngagement({
            clientId: server.store.snapshot().clients.at(-1)!.id,
            name: `E ${title}`,
          })).id,
          title,
        });
      }
      const cases: readonly [string, string][] = [
        ["/search?q=R%26D+%2B+Ops&q=ignored&owner=nobody", "R&D + Ops"],
        ["/search?q=R%2526D", "R%26D"],
        ["/search?q=Question?mark", "Question?mark"],
        ["/search?q=Draft+%3Cx%3E+%26+%22Q%22", 'Draft <x> & "Q"'],
      ];
      for (const [path, expected] of cases) {
        const reply = await request(server.origin, path);
        assert.equal(reply.status, 200, path);
        const form = parseForm(reply.body);
        assert.equal(form.controls.get("q")?.value, expected, path);
        const main = mainContentOf(reply.body);
        const tasks = rowsOf(groupOf(main, "Tasks"));
        assert.equal(tasks.length, 1, `${path} finds one task`);
        assert.equal(linkOf(tasks[0]!).text, expected, path);
        assert.doesNotMatch(reply.body, /<x>/, `${path} escapes the stored title`);
      }
      // A passage is escaped in its own row too.
      const client = await server.store.createClient({ name: "Escapes" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Esc Eng" });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Esc Meeting",
        date: "2026-07-07",
      });
      await transcriptService(server.store).importTranscript(
        { kind: "paste", text: 'Text <x> & "Q"' },
        { meetingId: meeting.id },
      );
      const escaped = await request(server.origin, "/search?q=Text+%3Cx%3E");
      const passages = rowsOf(groupOf(mainContentOf(escaped.body), "Transcript passages"));
      assert.equal(passages.length, 1);
      assert.equal(fieldOf(passages[0]!, "Excerpt"), 'Text <x> & "Q"');
      assert.doesNotMatch(escaped.body, /<x>/);
    } finally {
      await server.close();
    }
  });
});

describe("search page: bounded groups, archive state and read-only responses", () => {
  it("keeps the exact task first, then 19 prefix rows, and notices the 22-match total", async () => {
    const dir = tempDir();
    const server = await running(await openStore(dir));
    try {
      const client = await server.store.createClient({ name: "Pinned" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Pinned Eng" });
      await server.store.createClient({ name: "Needle" });
      const seeded: string[] = [];
      for (let index = 0; index <= 20; index += 1) {
        const task = await server.store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: `Needle ${String(index).padStart(2, "0")}`,
        });
        seeded.push(task.id);
      }
      const exact = await server.store.createTask({ clientId: client.id, engagementId: engagement.id, title: "Needle" });
      const expectedHrefs = [exact.id, ...seeded.sort().slice(0, 19)].map((id) => `/tasks/${encodeURIComponent(id)}`);

      const reply = await request(server.origin, "/search?q=needle");
      const main = mainContentOf(reply.body);
      const tasks = rowsOf(groupOf(main, "Tasks"));
      assert.deepEqual(tasks.map((row) => linkOf(row).href), expectedHrefs);
      assert.equal(tasks.length, 20);
      assert.equal([...main.matchAll(/Showing 20 of 22 matches\./g)].length, 1, "one notice inside Tasks");
      assert.match(groupOf(main, "Tasks"), /Showing 20 of 22 matches\./);
      const clients = rowsOf(groupOf(main, "Clients"));
      assert.equal(clients.length, 1);
      assert.doesNotMatch(groupOf(main, "Clients"), /Showing/);

      await server.store.setArchived("task", seeded.sort()[0]!, true);
      await server.store.setArchived("task", seeded.sort()[1]!, true);
      const archived = await request(server.origin, "/search?q=needle");
      const archivedMain = mainContentOf(archived.body);
      // Sorted in place above, so the surviving 19 prefixes are already in lexical order.
      const remaining = [exact.id, ...seeded.slice(2)].map((id) => `/tasks/${encodeURIComponent(id)}`);
      const archivedTasks = rowsOf(groupOf(archivedMain, "Tasks"));
      assert.equal(archivedTasks.length, 20);
      assert.deepEqual(archivedTasks.map((row) => linkOf(row).href), remaining);
      assert.doesNotMatch(archivedMain, /Showing/);
    } finally {
      await server.close();
    }
  });

  it("narrows to the visible ancestors when a project or the client is archived", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    const server = await running(store);
    try {
      await seedBlue(store);
      const initial = await request(server.origin, "/search?q=blue");
      const initialMain = mainContentOf(initial.body);
      const initialRows = Object.fromEntries(
        BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(initialMain, heading))]),
      );
      assert.deepEqual(Object.keys(initialRows), BLUE_HEADINGS);

      await store.setArchived("project", "project-1", true);
      const hidden = await request(server.origin, "/search?q=blue");
      const hiddenMain = mainContentOf(hidden.body);
      assert.deepEqual(
        [...hiddenMain.matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((m) => unescapeHtml(m[1]!)),
        ["Clients", "Engagements", "Work items"],
      );
      for (const heading of ["Clients", "Engagements", "Work items"]) {
        assert.deepEqual(rowsOf(groupOf(hiddenMain, heading)), initialRows[heading], heading);
      }

      await store.setArchived("project", "project-1", false);
      const restored = await request(server.origin, "/search?q=blue");
      const restoredMain = mainContentOf(restored.body);
      for (const heading of BLUE_HEADINGS) {
        assert.deepEqual(rowsOf(groupOf(restoredMain, heading)), initialRows[heading], `${heading} is back`);
      }

      await store.setArchived("client", "client-1", true);
      const gone = await request(server.origin, "/search?q=blue");
      const goneMain = mainContentOf(gone.body);
      assert.match(goneMain, /No matches found\./);
      assert.equal([...goneMain.matchAll(/<section>/g)].length, 0);
    } finally {
      await server.close();
    }
  });

  it("leaves the snapshot, workspace.json and originals untouched and reopens identically", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    const server = await running(store);
    try {
      const blue = await seedBlue(store);
      // A second meeting with a file-backed transcript, so the read-only check
      // covers an original as well; the pasted meeting keeps its own content.
      const fileMeeting = await store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "Extra Meeting",
        date: "2026-05-06",
      });
      await transcriptService(store).importTranscript(
        { kind: "file", filename: "minutes.txt", bytes: new TextEncoder().encode("Blue file words.") },
        { meetingId: fileMeeting.id },
      );
      assert.notEqual(blue.passageId, "");
      const originals = join(dir, "originals");
      const capture = (): {
        snapshot: string;
        workspace: string;
        originals: readonly { name: string; bytes: string }[];
      } => ({
        snapshot: JSON.stringify(store.snapshot()),
        workspace: readFileSync(join(dir, "workspace.json"), "utf8"),
        originals: readdirSync(originals)
          .sort()
          .map((name) => ({ name, bytes: readFileSync(join(originals, name)).toString("base64") })),
      });
      const before = capture();
      assert.ok(before.originals.length > 0, "the fixture has a file-backed original");

      const blank = await request(server.origin, "/search");
      assert.match(mainContentOf(blank.body), /Enter a word or phrase to search the workspace\./);
      const matching = await request(server.origin, "/search?q=blue");
      assert.equal(rowsOf(groupOf(mainContentOf(matching.body), "Clients")).length, 1);
      const overflowing = await request(server.origin, "/search?q=blue");
      assert.ok(rowsOf(groupOf(mainContentOf(overflowing.body), "Transcript passages")).length >= 2);
      const missing = await request(server.origin, "/search?q=absent");
      assert.match(mainContentOf(missing.body), /No matches found\./);

      // The captured data is compared immediately, before any fixture change.
      const after = capture();
      assert.equal(after.snapshot, before.snapshot, "the snapshot is unchanged");
      assert.equal(after.workspace, before.workspace, "workspace.json is byte-identical");
      assert.deepEqual(after.originals, before.originals, "the originals are byte-identical");

      const baselineRows = rowsOf(groupOf(mainContentOf(matching.body), "Clients"));
      const baselineAll = BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(mainContentOf(matching.body), heading))]);
      await server.close();
      const reopened = await openStore(dir);
      const reopenedServer = await running(reopened);
      try {
        const again = await request(reopenedServer.origin, "/search?q=blue");
        const againMain = mainContentOf(again.body);
        assert.deepEqual(rowsOf(groupOf(againMain, "Clients")), baselineRows);
        assert.deepEqual(
          BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(againMain, heading))]),
          baselineAll,
        );
      } finally {
        await reopenedServer.close();
      }
    } finally {
      await server.close();
      await store.close();
    }
  });
});

describe("search page: the HTTP boundary", () => {
  it("delivers the query to a fixed Search handler and refuses other methods", async () => {
    const store = await openStore(tempDir());
    const seen: Array<{ method: string; path: string; form: Record<string, string>; q: string | undefined }> = [];
    const search: Route & { readonly method: "GET" } = {
      method: "GET",
      render(request) {
        seen.push({ method: request.method, path: request.path, form: request.form, q: request.query?.get("q") ?? undefined });
        return { status: 200, body: "fixed search\n" };
      },
    };
    const extensionRoute: Route = {
      method: "GET",
      render(request) {
        return { status: 200, body: `${request.path}|${JSON.stringify(request.form)}|${String(request.query)}\n` };
      },
    };
    const routes: Routes = {
      home: { get: { method: "GET", render: () => ({ status: 200, body: "home\n" }) } },
      health: { get: { method: "GET", render: () => ({ status: 200, body: "ok\n" }) } },
      search: { get: search },
      hierarchy: {
        match(path) {
          return path === "/search" ? path : null;
        },
        route() {
          return extensionRoute;
        },
      },
    };
    const server = await startServer({ store, port: 0, routes });
    try {
      const reply = await request(server.origin, "/search?q=a%2Bb");
      assert.equal(reply.status, 200);
      assert.deepEqual(seen, [{ method: "GET", path: "/search", form: {}, q: "a+b" }]);
      const trailing = await request(server.origin, "/search/");
      assert.equal(trailing.status, 404);

      const post = await request(server.origin, "/search?q=x", { method: "POST", body: "q=x" });
      assert.equal(post.status, 405);
      assert.equal(post.headers.allow, "GET");
      const noOrigin = await request(server.origin, "/search?q=x", { method: "POST", body: "q=x", origin: null });
      assert.equal(noOrigin.status, 403);
      const wrongType = await request(server.origin, "/search?q=x", {
        method: "POST",
        body: "q=x",
        contentType: "application/json",
      });
      assert.equal(wrongType.status, 415);
      assert.equal(seen.length, 1, "no refusal invoked the handler");

      const application = await running();
      try {
        assert.equal((await request(application.origin, "/search/")).status, 404, "the application table does not match /search/");
        assert.equal((await request(application.origin, "/search")).status, 200, "the fixed Search route answers /search");
        // The same test also checks the existing boundary behaviours.
        assert.equal((await request(application.origin, "/")).status, 200);
        const homePost = await request(application.origin, "/", { method: "POST", body: "" });
        assert.equal(homePost.status, 405);
        assert.equal(homePost.headers.allow, "GET, POST");
        assert.equal((await request(application.origin, "/health")).status, 200);
        assert.equal((await request(application.origin, "/health", { method: "POST", body: "" })).status, 405);
        assert.equal((await request(application.origin, "/search", { method: "POST", body: "q=x" })).status, 405);
      } finally {
        await application.close();
      }
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("falls through to the extension lookup when the Search slot is absent", async () => {
    const store = await openStore(tempDir());
    const seen: Array<Record<string, unknown>> = [];
    const routes: Routes = {
      home: { get: { method: "GET", render: () => ({ status: 200, body: "home\n" }) } },
      health: { get: { method: "GET", render: () => ({ status: 200, body: "ok\n" }) } },
      hierarchy: {
        match(path) {
          return path === "/search" ? path : null;
        },
        route() {
          return {
            method: "GET",
            render(request) {
              seen.push({ ...request });
              return { status: 200, body: "extension\n" };
            },
          };
        },
      },
    };
    const server = await startServer({ store, port: 0, routes });
    try {
      const reply = await request(server.origin, "/search?q=anything");
      assert.equal(reply.status, 200);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.path, "/search");
      assert.deepEqual(seen[0]!.form, {});
      assert.equal(Object.hasOwn(seen[0]!, "query"), false, "an extension route keeps its query-free shape");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("takes exactly one snapshot per Search GET and makes no other store calls", async () => {
    const store = await openStore(tempDir());
    await seedBlue(store);
    const counters = { snapshots: 0, other: 0 };
    const methods = [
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
      "listTasks",
      "listItems",
      "listMeetings",
      "close",
    ];
    const instrumented = new Proxy(store, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key === "snapshot") {
          return () => {
            counters.snapshots += 1;
            return target.snapshot();
          };
        }
        if (typeof key === "string" && methods.includes(key)) {
          return (...args: unknown[]) => {
            counters.other += 1;
            return (value as (...rest: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Store;
    const server = await startServer({ store: instrumented, port: 0, routes: registerRoutes(instrumented) });
    try {
      for (const path of ["/search?q=blue", "/search", "/search?q=absent"]) {
        counters.snapshots = 0;
        counters.other = 0;
        const reply = await request(server.origin, path);
        assert.equal(reply.status, 200, path);
        assert.equal(counters.snapshots, 1, `${path} takes one snapshot`);
        assert.equal(counters.other, 0, `${path} makes no other store call`);
      }
    } finally {
      await server.close();
      await store.close();
    }
  });
});
