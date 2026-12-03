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
import { mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PASSAGES_PAGE_MAX_BYTES, passagesSection, sourcePageHref } from "../src/transcript-source-pages.ts";
import { registerRoutes } from "../src/index.ts";
import { PAGE_HEADERS, renderPage } from "../src/html.ts";
import { layoutContextFor } from "../src/layout.ts";
import { startServer, type Route, type Routes } from "../src/server.ts";
import { openStore, type FileSystem, type Store } from "../src/store.ts";
import { transcriptService, type TranscriptSourceRead, type TranscriptStore } from "../src/transcript-store.ts";
import type { OriginalFileSystem } from "../src/transcript-files.ts";
import {
  get,
  parseForm,
  renderedPassages,
  sectionOf,
  splitLink,
  unescapeHtml,
  type Reply,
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

/**
 * One POST probe with the canonical Host header: the guard cases a GET helper
 * cannot express. Every GET in this file goes through the shared `get` helper.
 */
function post(
  base: string,
  path: string,
  options: { body?: string; origin?: string | null; contentType?: string | null } = {},
): Promise<Reply> {
  const url = new URL(base);
  const body = options.body ?? "";
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  const origin = options.origin === undefined ? url.origin : options.origin;
  if (origin !== null) headers.origin = origin;
  const contentType = options.contentType === undefined ? "application/x-www-form-urlencoded" : options.contentType;
  if (contentType !== null) headers["content-type"] = contentType;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "POST", path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes, body: bytes.toString("utf8") });
        });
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
  return unescapeHtml(value[1]!.replace(/<[^>]*>/g, "")).replace(/\u00a0/g, " ").trim();
}

/**
 * The complete set of labelled ancestry fields a row shows, label to visible
 * value. A client row shows none, so its result is the empty set; comparing the
 * whole set catches a missing field as well as an extra or mislabelled one.
 */
function ancestryOf(row: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of row.matchAll(/<span class="field-label">([\s\S]*?)<\/span>/g)) {
    const label = unescapeHtml(match[1]!).trim();
    if (!["Client", "Engagement", "Project"].includes(label)) continue;
    fields[label] = fieldOf(row, label);
  }
  return fields;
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
  return get(base, `${form.action}?${query.toString()}`);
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

/**
 * The transcript-service view reached through one store, with a record of every
 * borrowed method access. The proxy wraps the service the store itself would
 * build, so the test's own setup calls and a handler's
 * `transcriptService(store)` are counted through the same path: the store handed
 * to `registerRoutes` and `startServer` answers `transcriptService` with this
 * one counting view, which is exactly how a page borrows the service.
 */
function countingTranscriptService(store: Store): {
  readonly service: TranscriptStore;
  accessed(): boolean;
  reset(): void;
} {
  let accessed = false;
  const service = new Proxy(transcriptService(store), {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key === "string" && key !== "then" && typeof value === "function") {
        accessed = true;
        return (value as (...rest: unknown[]) => unknown).bind(target);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TranscriptStore;
  return {
    service,
    accessed: () => accessed,
    reset: () => {
      accessed = false;
    },
  };
}

/**
 * The instrumented store the application is registered and started with: every
 * read of its `transcriptService` property hands back the one counting view, so
 * a page that borrows the service through the store is observed.
 */
function countingStore(store: Store, counting: { readonly service: TranscriptStore }): Store {
  return new Proxy(store, {
    get(target, key, receiver) {
      if (key === "transcriptService") return () => counting.service;
      return Reflect.get(target, key, receiver);
    },
  }) as Store;
}

/** One element counted inside main: its rendered tag and its attributes. */
interface Element {
  readonly tag: string;
  readonly attributes: string;
}

/**
 * The elements of one tag inside a fragment, in rendered order. A count is read
 * from the markup itself rather than from a helper's parsed view, so extra or
 * missing controls are visible: a second form, a stray input or a duplicate
 * label fails the count.
 */
function elementsOf(fragment: string, tag: string): Element[] {
  return [...fragment.matchAll(new RegExp(`<${tag}(\\s[^>]*)?>`, "g"))].map((match) => ({
    tag,
    attributes: match[1] ?? "",
  }));
}

/** The value of one attribute, unescaped, or the fallback when it is absent. */
function attributeOf(element: Element, name: string, fallback: string | null = null): string | null {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(element.attributes);
  return match === null ? fallback : unescapeHtml(match[1]!);
}

/**
 * The visible text of one `<label>` inside a fragment: the text between the
 * label's own tag and its closing tag, tags stripped.
 */
function labelTextOf(fragment: string): string {
  const match = /<label[^>]*>([\s\S]*?)<\/label>/.exec(fragment);
  assert.notEqual(match, null, "the fragment carries a label");
  return match![1]!.replace(/<[^>]*>/g, "");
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
      // Count the form, its label and its input inside main, then check the
      // label's `for` against the input's actual rendered id.
      const forms = elementsOf(main, "form");
      assert.equal(forms.length, 1, "one GET form inside main");
      assert.equal(forms[0]!.attributes.includes('method="get"'), true, "the form is a GET form");
      assert.equal(attributeOf(forms[0]!, "action"), "/search");
      const labels = elementsOf(main, "label");
      assert.equal(labels.length, 1, "exactly one label inside main");
      assert.equal(unescapeHtml(labelTextOf(main)), "Search the workspace");
      const inputs = elementsOf(main, "input");
      assert.equal(inputs.length, 1, "exactly one input inside main");
      assert.equal(attributeOf(inputs[0]!, "name"), "q");
      assert.equal(attributeOf(inputs[0]!, "type"), "search");
      assert.equal(inputs[0]!.attributes.includes("disabled"), false, "the input is enabled");
      const inputId = attributeOf(inputs[0]!, "id");
      assert.notEqual(inputId, null, "the input carries an id");
      assert.equal(attributeOf(labels[0]!, "for"), inputId, "the sole label targets the enabled input's own id");
      assert.equal(form.controls.get("q")?.type, "search");
      assert.equal(form.controls.get("q")?.enabled, true);
      assert.equal([...main.matchAll(/<button type="submit">Search<\/button>/g)].length, 1);
      assert.doesNotMatch(page.body, /<script/);
      assert.doesNotMatch(main, /method="post"/);
      assert.doesNotMatch(main, /<textarea|<select/i);
      assert.equal([...main.matchAll(/<input[^>]*type="submit"/gi)].length, 0, "the submit control is a button, not an input");
      assert.equal([...main.matchAll(/<input[^>]*type="(hidden|file|checkbox|radio)"/gi)].length, 0, "no write controls");
      assert.equal([...main.matchAll(/<(button|a)[^>]*>\s*(Delete|Archive|Save|Restore)\s*</gi)].length, 0, "no write action");

      for (const path of ["/search", "/search?q=", "/search?q=+%09+", "/search??q=anything"]) {
        const reply = await get(server.origin, path);
        assert.equal(reply.status, 200, path);
        const content = mainContentOf(reply.body);
        assert.match(content, /Enter a word or phrase to search the workspace\./, path);
        assert.equal([...content.matchAll(/<section>/g)].length, 0, `${path} has no groups`);
        assert.notEqual(parseForm(reply.body).action, "", `${path} keeps the form`);
      }
      const missing = await get(server.origin, "/search?q=unfindable");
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
        const reply = await get(server.origin, path);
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
        const detail = await get(server.origin, href);
        assert.equal(detail.status, 200, `${href} is readable`);
        assert.match(detail.body, new RegExp(`<h1>${title}</h1>`), `${href} is the ${title} page`);
      }
      const engagements = rowsOf(groupOf(main, "Engagements"))[0]!;
      assert.deepEqual(ancestryOf(engagements), { Client: "Blue Client" }, "Engagements");
      const projects = rowsOf(groupOf(main, "Projects"))[0]!;
      assert.deepEqual(ancestryOf(projects), { Client: "Blue Client", Engagement: "Blue Engagement" });
      const tasks = rowsOf(groupOf(main, "Tasks"))[0]!;
      assert.deepEqual(ancestryOf(tasks), {
        Client: "Blue Client",
        Engagement: "Blue Engagement",
        Project: "Blue Project",
      });
      const items = rowsOf(groupOf(main, "Work items"))[0]!;
      assert.deepEqual(ancestryOf(items), {
        Client: "Blue Client",
        Engagement: "Blue Engagement",
        Project: "(no project)",
      }, "Blue Item is unscoped");
      const meetings = rowsOf(groupOf(main, "Meetings"))[0]!;
      assert.deepEqual(ancestryOf(meetings), {
        Client: "Blue Client",
        Engagement: "Blue Engagement",
        Project: "Blue Project",
      });
      assert.deepEqual(ancestryOf(rowsOf(groupOf(main, "Clients"))[0]!), {}, "a client row carries no ancestor fields");

      const passageRows = rowsOf(groupOf(main, "Transcript passages"));
      assert.equal(passageRows.length, 1);
      const passage = passageRows[0]!;
      assert.equal(linkOf(passage).text, "Pasted text");
      assert.deepEqual(ancestryOf(passage), {
        Client: "Blue Client",
        Engagement: "Blue Engagement",
        Project: "Blue Project",
      }, "the passage shows all three project-scoped ancestors");
      assert.equal(fieldOf(passage, "Meeting"), "Blue Meeting");
      assert.equal(fieldOf(passage, "Excerpt"), "A BLUE plan was agreed.", "the selector's excerpt collapses the stored tab");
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

  it("serves a near-limit passage document inside 262,144 bytes with both menu links present", async () => {
    // The passage reader's whole-document budget is `PASSAGES_PAGE_MAX_BYTES`,
    // 20 rows / 262,144 UTF-8 bytes, and the new Search link sits in both menu
    // presentations of every such document. This case finds the largest text
    // whose full 20-row page still fits, imports it for real, and measures the
    // complete HTTP response: a shell that grew by even a few bytes past the
    // recovered budget would push this document over the limit.
    const store = await openStore(tempDir());
    const server = await running(store);
    try {
      const client = await store.createClient({ name: "Budget" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Budget Eng" });
      const meeting = await store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Budget Meeting",
        date: "2026-08-08",
      });
      // Stored ids have fixed lengths: a transcript id is `sha256:` plus 64 hex
      // digits, a source id is two 64-digit hashes around the stored format
      // (`.paste.`), and a passage id is the transcript id plus `/pN`.
      // Measuring a detached read with ids of those exact lengths reproduces
      // the served document's cost.
      const fakeTranscriptId = `sha256:${"a".repeat(64)}`;
      const fakeSourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
      const layout = layoutContextFor(
        sourcePageHref(meeting.id, fakeTranscriptId, fakeSourceId, 1),
        store.snapshot(),
      );
      const paragraphs = 20;
      const measure = (length: number): { readonly bytes: number; readonly finalPage: number } => {
        const body = "A".repeat(length);
        const passages = Array.from({ length: paragraphs }, (_unused, index) => {
          const start = index * (length + 2);
          return {
            id: `${fakeTranscriptId}/p${String(index + 1)}`,
            sourceId: fakeSourceId,
            range: { start, end: start + length },
            location: { start, end: start + length, line: index * 2 + 1, column: 1 },
            text: body,
          };
        });
        const read: TranscriptSourceRead = {
          transcriptId: fakeTranscriptId,
          engagementId: engagement.id,
          meetingId: meeting.id,
          sourceId: fakeSourceId,
          format: "paste",
          filename: "Pasted text",
          originalBytes: new TextEncoder().encode(passages.map((p) => p.text).join("\n\n")),
          originalSha256: "d".repeat(64),
          extractedText: passages.map((p) => p.text).join("\n\n"),
          passages,
        };
        const section = passagesSection(read, meeting.id, { page: 1, layout });
        return { bytes: Buffer.byteLength(renderPage(section.title, section.body, layout).html, "utf8"), finalPage: section.finalPage };
      };
      let low = 1;
      let high = PASSAGES_PAGE_MAX_BYTES;
      assert.ok(measure(high).finalPage > 1, "the upper search bound does not fit one page");
      while (low < high) {
        const middle = Math.floor((low + high + 1) / 2);
        if (measure(middle).finalPage === 1) low = middle;
        else high = middle - 1;
      }
      const text = Array.from({ length: paragraphs }, () => "A".repeat(low)).join("\n\n");

      const imported = await transcriptService(store).importTranscript(
        { kind: "paste", text },
        { meetingId: meeting.id },
      );
      const snapshot = store.snapshot();
      const source = (snapshot.transcripts ?? []).find((t) => t.id === imported.transcript.id)!.sources[0]!;
      assert.equal(source.passages.length, paragraphs, "the fixture has twenty stored passages");
      const path = sourcePageHref(meeting.id, imported.transcript.id, source.id, 1);
      const reply = await get(server.origin, path);
      assert.equal(reply.status, 200);
      assert.ok(reply.bytes.length <= PASSAGES_PAGE_MAX_BYTES, `the document is ${reply.bytes.length} bytes, inside the limit`);
      assert.ok(
        reply.bytes.length >= PASSAGES_PAGE_MAX_BYTES - 16384,
        `the document is ${reply.bytes.length} bytes, near the 262,144-byte limit`,
      );
      const rows = renderedPassages(reply.body);
      assert.equal(rows.length, paragraphs, "one page serves all twenty rows");
      assert.equal(reply.body.includes('class="pager"'), false, "the fitting page carries no pager");
      // Both menus carry the one Search link that the recovered shell paid for.
      const navs = [...reply.body.matchAll(/<nav class="primary-nav" aria-label="Primary">([\s\S]*?)<\/nav>/g)];
      assert.equal(navs.length, 2, "the phone menu and the sidebar each render navigation");
      for (const [index, nav] of navs.entries()) {
        const links = [...nav[1]!.matchAll(/<li><a href="\/search"[^>]*>Search<\/a><\/li>/g)];
        assert.equal(links.length, 1, `menu ${index + 1} carries exactly one Search link`);
        assert.equal(Buffer.byteLength(links[0]![0], "utf8"), 37, "a Search link costs 37 bytes per menu, the 74 bytes the shell recovered");
      }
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

      const page = await get(server.origin, "/search?q=late+needle");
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
      // The tasks live under a neutrally named client and engagement, so the
      // only heading the query can match is Tasks itself.
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Retainer" });
      const titles = ["R&D + Ops", "R%26D", "Question?mark", 'Draft <x> & "Q"'] as const;
      const seeded = new Map<string, string>();
      for (const title of titles) {
        const task = await server.store.createTask({ clientId: client.id, engagementId: engagement.id, title });
        seeded.set(title, `/tasks/${encodeURIComponent(task.id)}`);
      }
      const cases: readonly [string, (typeof titles)[number]][] = [
        ["/search?q=R%26D+%2B+Ops&q=ignored&owner=nobody", "R&D + Ops"],
        ["/search?q=R%2526D", "R%26D"],
        ["/search?q=Question?mark", "Question?mark"],
        ["/search?q=Draft+%3Cx%3E+%26+%22Q%22", 'Draft <x> & "Q"'],
      ];
      for (const [path, expected] of cases) {
        const reply = await get(server.origin, path);
        assert.equal(reply.status, 200, path);
        const form = parseForm(reply.body);
        assert.equal(form.controls.get("q")?.value, expected, path);
        const main = mainContentOf(reply.body);
        // Tasks is the sole result heading, because no ancestor name matches.
        assert.deepEqual([...main.matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((m) => unescapeHtml(m[1]!)), ["Tasks"], path);
        const tasks = rowsOf(groupOf(main, "Tasks"));
        assert.equal(tasks.length, 1, `${path} finds exactly one task`);
        assert.deepEqual(linkOf(tasks[0]!), { href: seeded.get(expected), text: expected }, path);
        assert.doesNotMatch(reply.body, /<x>/, `${path} escapes the stored title`);
      }
      // A passage is escaped in its own row too.
      const escapeClient = await server.store.createClient({ name: "Escapes" });
      const escapeEngagement = await server.store.createEngagement({ clientId: escapeClient.id, name: "Esc Eng" });
      const meeting = await server.store.createMeeting({
        clientId: escapeClient.id,
        engagementId: escapeEngagement.id,
        title: "Esc Meeting",
        date: "2026-07-07",
      });
      await transcriptService(server.store).importTranscript(
        { kind: "paste", text: 'Text <x> & "Q"' },
        { meetingId: meeting.id },
      );
      const escaped = await get(server.origin, "/search?q=Text+%3Cx%3E");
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

      const reply = await get(server.origin, "/search?q=needle");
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
      const archived = await get(server.origin, "/search?q=needle");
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
      const initial = await get(server.origin, "/search?q=blue");
      const initialMain = mainContentOf(initial.body);
      const initialRows = Object.fromEntries(
        BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(initialMain, heading))]),
      );
      assert.deepEqual(Object.keys(initialRows), BLUE_HEADINGS);

      await store.setArchived("project", "project-1", true);
      const hidden = await get(server.origin, "/search?q=blue");
      const hiddenMain = mainContentOf(hidden.body);
      assert.deepEqual(
        [...hiddenMain.matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((m) => unescapeHtml(m[1]!)),
        ["Clients", "Engagements", "Work items"],
      );
      for (const heading of ["Clients", "Engagements", "Work items"]) {
        assert.deepEqual(rowsOf(groupOf(hiddenMain, heading)), initialRows[heading], heading);
      }

      await store.setArchived("project", "project-1", false);
      const restored = await get(server.origin, "/search?q=blue");
      const restoredMain = mainContentOf(restored.body);
      for (const heading of BLUE_HEADINGS) {
        assert.deepEqual(rowsOf(groupOf(restoredMain, heading)), initialRows[heading], `${heading} is back`);
      }

      await store.setArchived("client", "client-1", true);
      const gone = await get(server.origin, "/search?q=blue");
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
        {
          kind: "file",
          filename: "minutes.txt",
          bytes: new TextEncoder().encode(
            [...Array.from({ length: 24 }, (_unused, index) => `Blue file paragraph ${String(index + 1)}.`), "Blue closing."].join("\n\n"),
          ),
        },
        { meetingId: fileMeeting.id },
      );
      assert.notEqual(blue.passageId, "");
      const originals = join(dir, "originals");
      // The snapshot is compared as its own JSON text; workspace.json and every
      // original are compared as exact bytes, so a byte-level rewrite that left
      // JSON equal would still fail.
      const capture = (): {
        snapshot: string;
        workspace: Buffer;
        originals: readonly { name: string; bytes: Buffer }[];
      } => ({
        snapshot: JSON.stringify(store.snapshot()),
        workspace: readFileSync(join(dir, "workspace.json")),
        originals: readdirSync(originals)
          .sort()
          .map((name) => ({ name, bytes: readFileSync(join(originals, name)) })),
      });
      const before = capture();
      assert.ok(before.originals.length > 0, "the fixture has a file-backed original");

      const matchingMain = mainContentOf((await get(server.origin, "/search?q=blue")).body);
      const overflowingRows = rowsOf(groupOf(matchingMain, "Transcript passages"));
      assert.equal(overflowingRows.length, 20, "the fixture overflows the passage group");
      assert.match(groupOf(matchingMain, "Transcript passages"), /Showing 20 of \d+ matches\./);

      // All four request states are repeated inside the observation window.
      for (const round of [1, 2]) {
        const blank = await get(server.origin, "/search");
        assert.match(mainContentOf(blank.body), /Enter a word or phrase to search the workspace\./, `round ${round}`);
        // An ordinary match: one passage row and no overflow notice.
        const matching = await get(server.origin, "/search?q=Blue+closing");
        const matchingRows = rowsOf(groupOf(mainContentOf(matching.body), "Transcript passages"));
        assert.equal(matchingRows.length, 1, `round ${round} matching row`);
        assert.equal(fieldOf(matchingRows[0]!, "Excerpt"), "Blue closing.", `round ${round} matching excerpt`);
        assert.doesNotMatch(groupOf(mainContentOf(matching.body), "Transcript passages"), /Showing/, `round ${round} matching notice`);
        const overflowing = await get(server.origin, "/search?q=blue");
        assert.equal(rowsOf(groupOf(mainContentOf(overflowing.body), "Transcript passages")).length, 20, `round ${round}`);
        assert.match(
          groupOf(mainContentOf(overflowing.body), "Transcript passages"),
          /Showing 20 of \d+ matches\./,
          `round ${round} shows the overflow notice`,
        );
        const missing = await get(server.origin, "/search?q=absent");
        assert.match(mainContentOf(missing.body), /No matches found\./, `round ${round}`);
      }

      // The captured data is compared immediately, before closing or mutating
      // the fixture, so no fixture change can mix into the comparison.
      const after = capture();
      assert.deepEqual(after.snapshot, before.snapshot, "the snapshot is unchanged");
      assert.deepEqual(after.workspace, before.workspace, "workspace.json is byte-identical");
      assert.deepEqual(after.originals, before.originals, "the originals are byte-identical");

      const baselineAll = BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(matchingMain, heading))]);
      const baselineOrder = rowsOf(groupOf(matchingMain, "Transcript passages")).map((row) => linkOf(row));
      await server.close();
      const reopened = await openStore(dir);
      const reopenedServer = await running(reopened);
      try {
        const again = await get(reopenedServer.origin, "/search?q=blue");
        const againMain = mainContentOf(again.body);
        assert.deepEqual(
          BLUE_HEADINGS.map((heading) => [heading, rowsOf(groupOf(againMain, heading))]),
          baselineAll,
          "the reopened page keeps every group's ordered rows",
        );
        assert.deepEqual(
          rowsOf(groupOf(againMain, "Transcript passages")).map((row) => linkOf(row)),
          baselineOrder,
          "the reopened passage rows keep their order and hrefs",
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
      const reply = await get(server.origin, "/search?q=a%2Bb");
      assert.equal(reply.status, 200);
      assert.deepEqual(seen, [{ method: "GET", path: "/search", form: {}, q: "a+b" }]);
      const trailing = await get(server.origin, "/search/");
      assert.equal(trailing.status, 404);

      const postReply = await post(server.origin, "/search?q=x", { body: "q=x" });
      assert.equal(postReply.status, 405);
      assert.equal(postReply.headers.allow, "GET");
      const noOrigin = await post(server.origin, "/search?q=x", { body: "q=x", origin: null });
      assert.equal(noOrigin.status, 403);
      const wrongType = await post(server.origin, "/search?q=x", {
        body: "q=x",
        contentType: "application/json",
      });
      assert.equal(wrongType.status, 415);
      assert.equal(seen.length, 1, "no refusal invoked the handler");

      const application = await running();
      try {
        assert.equal((await get(application.origin, "/search/")).status, 404, "the application table does not match /search/");
        assert.equal((await get(application.origin, "/search")).status, 200, "the fixed Search route answers /search");
        // The same test also checks the existing boundary behaviours.
        assert.equal((await get(application.origin, "/")).status, 200);
        const homePost = await post(application.origin, "/", { body: "" });
        assert.equal(homePost.status, 405);
        assert.equal(homePost.headers.allow, "GET, POST");
        assert.equal((await get(application.origin, "/health")).status, 200);
        assert.equal((await post(application.origin, "/health", { body: "" })).status, 405);
        assert.equal((await post(application.origin, "/search", { body: "q=x" })).status, 405);

        // The same case also proves the slot-absent fallback: a table without
        // the Search slot falls through to its own extension match on `/search`,
        // which receives the query-free request shape an extension keeps.
        const store = await openStore(tempDir());
        const seen: Array<Record<string, unknown>> = [];
        const absent: Routes = {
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
        const fallback = await startServer({ store, port: 0, routes: absent });
        try {
          assert.equal((await get(fallback.origin, "/search?q=anything")).status, 200);
          assert.equal(seen.length, 1);
          assert.equal(seen[0]!.path, "/search");
          assert.deepEqual(seen[0]!.form, {});
          assert.equal(Object.hasOwn(seen[0]!, "query"), false, "an extension route keeps its query-free shape");
        } finally {
          await fallback.close();
          await store.close();
        }
      } finally {
        await application.close();
      }
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("takes exactly one snapshot per Search GET and touches nothing else", async () => {
    const directory = tempDir();
    const counters = { snapshots: 0, store: 0, transcript: 0, reads: 0, writes: 0 };
    // The workspace's own adapters are observed in place: a read of any file
    // (an original included) and any write of any kind is counted, so a Search
    // response that read an original or wrote the workspace would fail.
    const fs: Partial<FileSystem> = {
      readFileSync: ((path: string, encoding?: "utf8"): string | Uint8Array => {
        counters.reads += 1;
        return encoding === undefined
          ? new Uint8Array(readFileSync(path))
          : (readFileSync(path, "utf8") as string);
      }) as FileSystem["readFileSync"],
      openSync: (path: string, flags: "wx" | "r") => {
        if (flags === "wx") counters.writes += 1;
        return openSync(path, flags);
      },
      writeSync: (fd: number, data: Uint8Array) => writeSync(fd, data),
      renameSync: (oldPath: string, newPath: string) => {
        counters.writes += 1;
        renameSync(oldPath, newPath);
      },
      unlinkSync: (path: string) => {
        counters.writes += 1;
        unlinkSync(path);
      },
    };
    const originalsFs: Partial<OriginalFileSystem> = {
      readFileSync: (path: string) => {
        counters.reads += 1;
        return new Uint8Array(readFileSync(path));
      },
      openSync: (path: string, flags: "wx" | "r") => {
        if (flags === "wx") counters.writes += 1;
        return openSync(path, flags);
      },
      writeSync: (fd: number, data: Uint8Array) => writeSync(fd, data),
      renameSync: (oldPath: string, newPath: string) => {
        counters.writes += 1;
        renameSync(oldPath, newPath);
      },
      unlinkSync: (path: string) => {
        counters.writes += 1;
        unlinkSync(path);
      },
    };
    const store = await openStore(directory, { fs, originalsFs });
    await seedBlue(store);
    // A file-backed source, so one matching GET carries a file-backed passage
    // hit and the original read that a passage row would need.
    const fileMeeting = await store.createMeeting({
      clientId: "client-1",
      engagementId: "engagement-1",
      title: "Filed Meeting",
      date: "2026-05-07",
    });
    await transcriptService(store).importTranscript(
      { kind: "file", filename: "filed.txt", bytes: new TextEncoder().encode("Blue filed passage.") },
      { meetingId: fileMeeting.id },
    );
    const instrumented = new Proxy(store, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key === "snapshot") {
          return () => {
            counters.snapshots += 1;
            return target.snapshot();
          };
        }
        if (typeof key === "string" && key !== "then" && typeof value === "function") {
          return (...args: unknown[]) => {
            counters.store += 1;
            return (value as (...rest: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Store;
    // The transcript-service view is observed through the registered store
    // itself: the store the application is given answers `transcriptService`
    // with the counting view, so a handler that borrows the service through its
    // own store is counted exactly as the test's setup call is. The setup read
    // below proves the counter sees a real borrow before each GET resets it.
    const counting = countingTranscriptService(instrumented);
    const service = counting.service;
    assert.equal(counting.accessed(), false, "the fixture's own imports borrowed no counting view");
    assert.equal(service.transcripts().length >= 2, true, "the borrowed service sees the seeded transcripts");
    assert.equal(counting.accessed(), true, "the counting view records the setup access");
    // The same instrumented store answers the fixed Search page, and it is the
    // store the routes and the server were both registered over.
    const bound = countingStore(instrumented, counting);
    const server = await startServer({ store: bound, port: 0, routes: registerRoutes(bound) });
    try {
      const filed = await get(server.origin, "/search?q=filed");
      const filedMain = mainContentOf(filed.body);
      assert.match(filedMain, /Blue filed passage\./, "the fixture serves a file-backed passage hit");
      assert.equal(rowsOf(groupOf(filedMain, "Transcript passages")).length, 1, "one file-backed passage row");
      for (const path of ["/search?q=blue", "/search?q=filed", "/search", "/search?q=absent"]) {
        counters.snapshots = 0;
        counters.store = 0;
        counters.reads = 0;
        counters.writes = 0;
        counting.reset();
        const reply = await get(server.origin, path);
        assert.equal(reply.status, 200, path);
        assert.equal(counters.snapshots, 1, `${path} takes exactly one snapshot across handler and rendering`);
        assert.equal(counters.store, 0, `${path} makes no other store call`);
        assert.equal(counting.accessed(), false, `${path} borrows no transcript service through the store`);
        assert.equal(counters.reads, 0, `${path} reads no original or file`);
        assert.equal(counters.writes, 0, `${path} writes nothing`);
      }
    } finally {
      await server.close();
      await store.close();
    }
  });
});
