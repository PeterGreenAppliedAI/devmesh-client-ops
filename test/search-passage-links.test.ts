/**
 * Search bookmarks resolved with the reader's own pagination.
 *
 * `passageSearchLinks` answers where the transcript reader will show a batch of
 * stored passages. Every assertion here is checked against the real reader: the
 * test starts a loopback server over a real on-disk store, selects the source's
 * own Passages link from the meeting page's resolved source rows (the existing
 * `meetingSourceRows` fixture), walks that reader's `Next` links to its real
 * served pages, and compares the lookup value verbatim with the row's own
 * rendered bookmark. The destination is then fetched and the whole served
 * document must carry exactly one `id` attribute equal to the decoded fragment.
 *
 * The fixtures are synthetic: 21 short paragraphs, two escaping-heavy
 * paragraphs, one 100,000-character paragraph, and the same canonical text
 * imported as a paste and as a TXT file, which share one transcript and one
 * stored passage id across two sources.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { passageSearchLinks } from "../src/transcript-source-pages.ts";
import type { Passage } from "../src/transcript.ts";
import { get, meetingSourceRows, renderedPassages, splitLink, unescapeHtml } from "./fixtures/transcript-http.ts";
import { readSearch } from "./collection-page.ts";
import { readTranscript } from "./transcript-page.ts";

// ---------------------------------------------------------------------------
// A temporary workspace and its loopback reader
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "search-passage-links-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start the real application over a real on-disk store on an ephemeral port. */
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

const encoder = new TextEncoder();

/** One client, engagement and meeting, which is the whole fixture hierarchy. */
async function meeting(store: Store, title = "Links"): Promise<{ meetingId: string; engagementId: string }> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
  const created = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title,
    date: "2026-09-09",
    notes: "Notes.",
  });
  return { meetingId: created.id, engagementId: engagement.id };
}

interface Imported {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceIds: readonly string[];
}

/** Import one source through the borrowed transcript service. */
async function importFor(
  store: Store,
  meetingId: string,
  input: Parameters<ReturnType<typeof transcriptService>["importTranscript"]>[0],
): Promise<Imported> {
  const result = await transcriptService(store).importTranscript(input, { meetingId });
  return {
    meetingId: result.meeting.id,
    transcriptId: result.transcript.id,
    sourceIds: [...result.sourceIds],
  };
}

/**
 * The pre-existing fragment spelling of a stored passage, rebuilt in the test
 * from the stored ids alone: the source's and passage's code units as four
 * lowercase hex digits each. It is deliberately not imported from the module
 * under test, so a changed anchor spelling in the reader or in the lookup is
 * caught rather than silently agreed with.
 */
function baseAnchor(sourceId: string, passageId: string): string {
  const unitHex = (value: string): string => {
    let hex = "";
    for (let index = 0; index < value.length; index += 1) {
      hex += value.charCodeAt(index).toString(16).padStart(4, "0");
    }
    return hex;
  };
  return `passage-${unitHex(sourceId)}-${unitHex(passageId)}`;
}

/** The stored passages of one source, read from the snapshot. */
function storedPassages(snapshot: Snapshot, transcriptId: string, sourceId: string): readonly Passage[] {
  return storedSource(snapshot, transcriptId, sourceId).passages;
}

/** The stored source, with its filename and format. */
function storedSource(snapshot: Snapshot, transcriptId: string, sourceId: string) {
  const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === transcriptId);
  assert.notEqual(transcript, undefined);
  const source = transcript!.sources.find((candidate) => candidate.id === sourceId);
  assert.notEqual(source, undefined);
  return source!;
}

// ---------------------------------------------------------------------------
// Walking the real reader
// ---------------------------------------------------------------------------

/** One served passages page: its request path and the rows it renders. */
interface ReaderPage {
  readonly path: string;
  readonly rows: ReturnType<typeof renderedPassages>;
}

/** The meeting detail path that lists a meeting's source rows. */
function meetingPath(meetingId: string): string {
  return `/meetings/${encodeURIComponent(meetingId)}`;
}

/**
 * Where one stored source sits among its meeting's listed source rows. The
 * meeting page lists each committed source of each of the meeting's
 * transcripts, in stored order, so the position is read from the snapshot the
 * page itself was rendered from.
 */
function sourceRowIndex(snapshot: Snapshot, meetingId: string, transcriptId: string, sourceId: string): number {
  let index = 0;
  for (const transcript of (snapshot.transcripts ?? []).filter((candidate) => candidate.meetingId === meetingId)) {
    for (const source of transcript.sources) {
      if (transcript.id === transcriptId && source.id === sourceId) return index;
      index += 1;
    }
  }
  assert.fail(`the meeting lists a source row for ${sourceId}`);
}

/**
 * The passages link a stored source renders on the meeting detail page,
 * resolved to a root-relative request target. The rows come from the existing
 * `meetingSourceRows` fixture, so the link is resolved from the page's own
 * markup and never built here; the requested source is selected from those
 * resolved rows by its position in the page's stored order.
 */
async function sourcePassagesPath(
  base: string,
  snapshot: Snapshot,
  meetingId: string,
  transcriptId: string,
  sourceId: string,
): Promise<string> {
  const path = meetingPath(meetingId);
  const detail = await get(base, path);
  assert.equal(detail.status, 200, `${path} is readable`);
  const rows = meetingSourceRows(base, path, detail.body);
  const source = storedSource(snapshot, transcriptId, sourceId);
  const row = rows[sourceRowIndex(snapshot, meetingId, transcriptId, sourceId)];
  assert.notEqual(row, undefined, `the meeting page lists the source ${sourceId}`);
  // The selected row is this source's own row: same filename, same format.
  assert.equal(row!.filename, source.filename);
  assert.equal(row!.format, source.format);
  return row!.passages;
}

/**
 * Walk the reader from its base passages path through every `Next` link, and
 * return each served page in order. The links are taken from the pages' own
 * markup and resolved against the page that rendered them.
 */
async function readerPages(base: string, passagesPath: string): Promise<ReaderPage[]> {
  const pages: ReaderPage[] = [];
  const seen = new Set<string>();
  let path = passagesPath;
  while (!seen.has(path)) {
    seen.add(path);
    const reply = await get(base, path);
    assert.equal(reply.status, 200, path);
    pages.push({ path, rows: renderedPassages(reply.body) });
    const next = [...reply.body.matchAll(/<a rel="next" href="([^"]+)"[^>]*>Next<\/a>/g)][0];
    if (next === undefined) break;
    const resolved = splitLink(base, path, unescapeHtml(next[1]));
    assert.equal(resolved.fragment, "", "a Next link carries no fragment");
    path = resolved.path;
  }
  return pages;
}

/**
 * The reader page and row that display a passage's first row: the page holding
 * the base anchor, which is the anchor of a whole passage or of its first part.
 * Continuation rows carry their own suffix anchor and never match it.
 */
function findRow(
  pages: readonly ReaderPage[],
  anchor: string,
): { readonly page: ReaderPage; readonly row: ReaderPage["rows"][number] } {
  let found: { page: ReaderPage; row: ReaderPage["rows"][number] } | undefined;
  for (const page of pages) {
    for (const row of page.rows) {
      if (row.anchor !== anchor) continue;
      assert.equal(found, undefined, `the anchor ${anchor} is displayed once`);
      found = { page, row };
    }
  }
  assert.notEqual(found, undefined, `the reader displays the base anchor ${anchor}`);
  return found!;
}

/** The HTML escaping of one anchor value, for the exact `id` attribute check. */
function escapeOf(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * How many `id` attributes in one whole served document carry the given anchor.
 * The count covers the entire document, not only the rendered passage rows.
 */
function idTargets(document: string, anchor: string): number {
  return document.split(`id="${escapeOf(anchor)}"`).length - 1;
}

/**
 * Fetch one lookup value's path and assert it answers 200 with exactly one `id`
 * attribute, anywhere in the whole document, equal to the decoded fragment. The
 * fragment is never sent to the server.
 */
async function assertTarget(base: string, value: string): Promise<void> {
  const at = value.indexOf("#");
  assert.ok(at > 0, `the lookup value ${value} carries a fragment`);
  const path = value.slice(0, at);
  const fragment = value.slice(at + 1);
  const reply = await get(base, path);
  assert.equal(reply.status, 200, `${path} is readable`);
  const anchor = decodeURIComponent(fragment);
  assert.equal(idTargets(reply.body, anchor), 1, `the whole document at ${path} carries exactly one id="${anchor}"`);
}

/**
 * Assert one lookup value against the reader: it is verbatim the value's own
 * page path and the row's own rendered bookmark — the value is compared directly
 * with `row.link` — and its destination answers with exactly one target id.
 */
async function assertLookup(
  base: string,
  pages: readonly ReaderPage[],
  sourceId: string,
  passageId: string,
  value: string | undefined,
): Promise<void> {
  assert.notEqual(value, undefined, `the lookup resolves ${passageId}`);
  const found = findRow(pages, baseAnchor(sourceId, passageId));
  assert.equal(value, found.row.link, `the lookup value is the row's own rendered link for ${passageId}`);
  assert.equal(value!.slice(0, value!.indexOf("#")), found.page.path, "the page path is the reader's own");
  await assertTarget(base, value!);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The 21 short paragraphs, each separated by one blank line. */
const LINES = Array.from({ length: 21 }, (_, index) => `Line ${String(index + 1).padStart(2, "0")}`).join("\n\n");
/** Two paragraphs whose escaping alone makes the pair exceed the page budget. */
const AMPERSANDS = `${"&".repeat(30_000)}\n\n${"&".repeat(30_000)}`;
/** One very long paragraph, which the reader shows as continuations. */
const LONG_AMPERSANDS = "&".repeat(100_000);
/** The same canonical text as a paste and as a whitespace-different TXT file. */
const SHARED_PASTE = "Shared words.";
const SHARED_TXT = "  Shared words.\n";

// ---------------------------------------------------------------------------
// The acceptance cases
// ---------------------------------------------------------------------------

describe("search passage links: the reader's actual pagination", () => {
  it("D2 reads the source, meeting and excerpt from one Search hit and follows it to that passage", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Notes review");
      // Twenty-one short paragraphs as one TXT file; only the last one carries
      // the searched word, so the hit cannot be a page-one row by accident.
      const paragraphs = Array.from({ length: 21 }, (_unused, index) =>
        index === 20 ? "Narwhal appears once here." : `Line ${String(index + 1).padStart(2, "0")}`,
      );
      const imported = await importFor(server.store, meetingId, {
        kind: "file",
        bytes: encoder.encode(paragraphs.join("\n\n")),
        filename: "notes.txt",
      });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const snapshot = server.store.snapshot();
      const source = storedSource(snapshot, imported.transcriptId, sourceId);
      assert.equal(source.filename, "notes.txt", "the source is the imported TXT file");
      assert.equal(source.passages.length, 21, "every paragraph is one stored passage");

      const reply = await get(server.origin, "/search?q=Narwhal");
      assert.equal(reply.status, 200, reply.body);
      const page = readSearch(reply.body);
      assert.equal(page.query, "Narwhal", "the query control keeps the submitted word");
      const passages = page.group("Passages");
      assert.notEqual(passages, undefined, "the match is drawn under Passages");
      assert.equal(passages!.range, "Showing 1 of 1");
      assert.equal(passages!.rows.length, 1, "exactly one passage row");
      const hit = passages!.rows[0];
      // The source, the meeting and the excerpt are read from the same row.
      assert.deepEqual(
        [hit.meetingId, hit.transcriptId, hit.sourceId, hit.passageId],
        [meetingId, imported.transcriptId, sourceId, source.passages[20].id],
        "the row names the meeting, transcript, source and passage it shows",
      );
      assert.equal(hit.field("Source")?.text, "notes.txt", "the filename is displayed beside the excerpt");
      assert.equal(hit.field("Meeting")?.text, "Notes review", "the meeting is displayed beside the excerpt");
      assert.equal(
        hit.field("Excerpt")?.text,
        "Narwhal appears once here.",
        "the exact excerpt of the matching passage is displayed",
      );
      const linked = hit.field("Source")?.links ?? [];
      assert.equal(linked.length, 1, "the filename is the row's one reader link");
      assert.equal(linked[0].label, "notes.txt");

      // Following the filename link lands on the passage holding that excerpt.
      const { path, fragment } = splitLink(server.origin, "/search", linked[0].href);
      assert.ok(fragment !== "", "the link carries a bookmark fragment");
      const reader = await get(server.origin, path);
      assert.equal(reader.status, 200, `${path} is readable`);
      const anchor = decodeURIComponent(fragment);
      const rows = renderedPassages(reader.body).filter((row) => row.anchor === anchor);
      assert.equal(rows.length, 1, `the fragment ${anchor} targets exactly one passage row`);
      assert.equal(rows[0].text, hit.field("Excerpt")?.text, "the target row shows the same excerpt the Search hit did");
      assert.ok(path.endsWith("/page/2"), `the bookmark names the reader page that holds row 21: ${path}`);
    } finally {
      await server.close();
    }
  });

  it("places 21 paragraphs on two pages and links each stored id to its own row", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Lines");
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: LINES });
      const transcriptId = imported.transcriptId;
      const sourceId = imported.sourceIds[0];
      const snapshot = server.store.snapshot();
      const passages = storedPassages(snapshot, transcriptId, sourceId);
      assert.equal(passages.length, 21, "every paragraph is one stored passage");

      // The real reader, walked from the source row's own resolved link.
      const base = await sourcePassagesPath(server.origin, snapshot, meetingId, transcriptId, sourceId);
      const pages = await readerPages(server.origin, base);
      assert.equal(pages.length, 2, "the reader serves two pages");

      // D3: the first page shows the first 20 stored passages in order with a
      // Next link; following it shows the twenty-first row and names the base
      // passages URL as its Previous destination.
      const firstReply = await get(server.origin, base);
      assert.equal(firstReply.status, 200);
      const firstPage = readTranscript(firstReply.body);
      assert.deepEqual(firstPage.orderedIds(), passages.slice(0, 20).map((passage) => passage.id), "page one lists the first twenty stored passages in order");
      assert.deepEqual(firstPage.orderedQuotes(), passages.slice(0, 20).map((passage) => passage.text), "page one quotes them exactly");
      assert.equal(firstPage.rowCount(), 20, "page one holds its bounded row count");
      assert.equal(firstPage.rowRange(), "Rows 1–20 of 21", "page one names the rows it shows");
      assert.equal(firstPage.pageText(), "Page 1 of 2");
      assert.equal(firstPage.pager()?.previous, undefined, "page one offers no Previous");
      const next = firstPage.pager()?.next;
      assert.notEqual(next, undefined, "page one offers a Next link");
      assert.equal(next!.label, "Next");
      const nextPath = splitLink(server.origin, base, next!.href).path;
      assert.equal(nextPath, `${base}/page/2`, "Next names the canonical second page");

      const secondReply = await get(server.origin, nextPath);
      assert.equal(secondReply.status, 200);
      const secondPage = readTranscript(secondReply.body);
      assert.equal(secondPage.rowCount(), 1, "the second page shows the remaining row");
      assert.deepEqual(secondPage.orderedIds(), [passages[20].id], "the second page shows the twenty-first stored passage");
      assert.deepEqual(secondPage.orderedQuotes(), [passages[20].text]);
      assert.equal(secondPage.orderedQuotes()[0], "Line 21");
      assert.equal(secondPage.rowRange(), "Rows 21–21 of 21");
      assert.equal(secondPage.pageText(), "Page 2 of 2");
      assert.equal(secondPage.listStart(), 21, "the second page continues the ordered list at its first row");
      const previous = secondPage.pager()?.previous;
      assert.notEqual(previous, undefined, "the second page offers a Previous link");
      assert.equal(previous!.label, "Previous");
      assert.equal(splitLink(server.origin, nextPath, previous!.href).path, base, "Previous names the base passages URL");
      assert.equal(secondPage.pager()?.next, undefined, "the final page offers no Next");

      const ids = passages.map((passage) => passage.id);
      // Requested in the acceptance order, with the fourth a repeat.
      const batch = [ids[20], ids[0], ids[19], ids[20]];
      const links = passageSearchLinks(snapshot, meetingId, transcriptId, sourceId, batch);
      assert.equal(links.size, 3, "the repeat is deduplicated and each distinct id is one entry");
      assert.deepEqual([...links.keys()], [ids[0], ids[19], ids[20]], "entries are in reader order");

      for (const [index, expectedPage] of [
        [0, pages[0]],
        [19, pages[0]],
        [20, pages[1]],
      ] as const) {
        const passage = passages[index];
        const value = links.get(passage.id);
        assert.notEqual(value, undefined, passage.id);
        const found = findRow(pages, baseAnchor(sourceId, passage.id));
        assert.equal(found.page.path, expectedPage.path, `paragraph ${index + 1} sits on ${expectedPage.path}`);
        assert.equal(value, found.row.link, `the lookup value is verbatim the row's own link for ${passage.id}`);
        assert.equal(value!.slice(0, value!.indexOf("#")), expectedPage.path, "the page path is the reader's");
        await assertTarget(server.origin, value!);
      }
      // Page one is the base URL, page two is the canonical `/page/2` shape.
      assert.equal(pages[0].path, base);
      assert.equal(pages[1].path, `${base}/page/2`);
      assert.equal(links.get(ids[0])!.slice(0, links.get(ids[0])!.indexOf("#")), base);
      assert.equal(links.get(ids[20])!.slice(0, links.get(ids[20])!.indexOf("#")), `${base}/page/2`);
      // The value never infers a page from the row's ordinal divided by 20: the
      // twentieth paragraph is on page one because it genuinely fits there.
      assert.notEqual(links.get(ids[19])!.slice(0, links.get(ids[19])!.indexOf("#")), `${base}/page/2`);
    } finally {
      await server.close();
    }
  });

  it("puts an escaping-heavy second paragraph on page two although it is the second row", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Ampersands");
      // Two paragraphs, each of which fits a page alone; escaping makes the pair
      // exceed the complete-document budget, so they cannot share one page.
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: AMPERSANDS });
      const sourceId = imported.sourceIds[0];
      const snapshot = server.store.snapshot();
      const passage = storedPassages(snapshot, imported.transcriptId, sourceId)[1];
      assert.notEqual(passage, undefined, "the second paragraph is stored");

      const pages = await readerPages(
        server.origin,
        await sourcePassagesPath(server.origin, snapshot, meetingId, imported.transcriptId, sourceId),
      );
      assert.equal(pages.length, 2, "the pair spans two pages");
      // Each page shows one complete paragraph: one row per page, no continuation.
      for (const page of pages) {
        assert.equal(page.rows.length, 1, `${page.path} shows one complete paragraph`);
        assert.equal(page.rows[0].text, "&".repeat(30_000), `${page.path} shows the whole paragraph`);
        assert.equal(page.rows[0].anchor.includes("--"), false, `${page.path} shows no continuation`);
      }

      const links = passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, [passage.id]);
      assert.equal(links.size, 1);
      const value = links.get(passage.id);
      const found = findRow(pages, baseAnchor(sourceId, passage.id));
      assert.equal(found.page.path, pages[1].path, "the second paragraph is on page two");
      // The lookup value is verbatim the row's own bookmark on that page.
      assert.equal(value, found.row.link, "the lookup value is the row's own rendered link");
      await assertTarget(server.origin, value!);
    } finally {
      await server.close();
    }
  });

  it("keeps one base bookmark for a paragraph the reader shows as continuations", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Long");
      // One stored passage whose escaped text needs several rows on its page.
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: LONG_AMPERSANDS });
      const sourceId = imported.sourceIds[0];
      const snapshot = server.store.snapshot();
      const passage = storedPassages(snapshot, imported.transcriptId, sourceId)[0];

      const base = await sourcePassagesPath(server.origin, snapshot, meetingId, imported.transcriptId, sourceId);
      const pages = await readerPages(server.origin, base);
      // The reader displays the long paragraph as continuations, each on its own
      // measured row, across however many pages the budget needs.
      assert.ok(pages.length >= 1, "the reader serves the continuation rows");
      const continuations = pages.flatMap((page) => page.rows.filter((row) => row.anchor.includes("--")));
      assert.ok(continuations.length >= 1, "the reader displays at least one continuation");
      assert.equal(pages[0].rows[0].anchor, baseAnchor(sourceId, passage.id), "the first row is the passage's own");

      const links = passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, [passage.id]);
      assert.equal(links.size, 1, "one passage is one entry, however many rows it takes");
      const value = links.get(passage.id);
      assert.equal(value, pages[0].rows[0].link, "the value is verbatim the first row's own link");
      assert.equal(value!.slice(0, value!.indexOf("#")), pages[0].path, "the base passages path");
      assert.equal(pages[0].path, base);
      await assertTarget(server.origin, value!);
      assert.equal(
        idTargets((await get(server.origin, pages[0].path)).body, baseAnchor(sourceId, passage.id)),
        1,
        "exactly one base-anchor target in the whole document",
      );
    } finally {
      await server.close();
    }
  });

  it("scopes one shared stored passage to each source's own reader and answers only reachable batches", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Shared");
      // A second, unrelated meeting with no source at all.
      const other = await server.store.createMeeting({
        clientId: server.store.snapshot().clients[0].id,
        engagementId: server.store.snapshot().engagements[0].id,
        title: "Unrelated",
        date: "2026-09-10",
        notes: "Notes.",
      });
      // The same canonical text from a paste and from a TXT file: one shared
      // transcript, two distinct sources, and one shared stored passage id.
      const pasted = await importFor(server.store, meetingId, { kind: "paste", text: SHARED_PASTE });
      const file = await importFor(server.store, meetingId, {
        kind: "file",
        bytes: encoder.encode(SHARED_TXT),
        filename: "shared.txt",
      });
      assert.equal(file.meetingId, pasted.meetingId);
      assert.equal(file.transcriptId, pasted.transcriptId, "one shared transcript");
      assert.ok(pasted.transcriptId.includes(":"), "a transcript id carries the canonical identity's colon");
      const snapshot = server.store.snapshot();
      // The exact snapshot handed to every lookup, deep-cloned before them all.
      // `structuredClone` keeps properties valued `undefined`, so a lookup that
      // added or dropped such a property is still visible below; a JSON copy
      // would drop them and hide that change.
      const before = structuredClone(snapshot);
      const pasteSource = pasted.sourceIds[pasted.sourceIds.length - 1];
      const fileSource = file.sourceIds[file.sourceIds.length - 1];
      assert.notEqual(pasteSource, fileSource, "the two originals are distinct sources");
      assert.equal(storedSource(snapshot, file.transcriptId, fileSource).format, "txt", "the second source is the TXT file");
      const pastePassages = storedPassages(snapshot, pasted.transcriptId, pasteSource);
      const filePassages = storedPassages(snapshot, file.transcriptId, fileSource);
      assert.equal(pastePassages[0].id, filePassages[0].id, "the canonical text's passage id is shared");
      const sharedId = pastePassages[0].id;
      assert.ok(sharedId.includes("/"), "a stored passage id carries its source prefix's slash");
      const missing = "sha256:" + "0".repeat(64) + "/p9";

      // Empty and mismatched batches in this same fixture: an empty request, an
      // absent id, an unknown meeting, transcript or source, and the real source
      // asked for under another existing meeting, all return empty maps.
      assert.equal(passageSearchLinks(snapshot, meetingId, pasted.transcriptId, pasteSource, []).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, pasted.transcriptId, pasteSource, [missing]).size, 0);
      assert.equal(passageSearchLinks(snapshot, "no-such-meeting", pasted.transcriptId, pasteSource, [sharedId]).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, "sha256:" + "0".repeat(64), pasteSource, [sharedId]).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, pasted.transcriptId, "source-9", [sharedId]).size, 0);
      assert.equal(passageSearchLinks(snapshot, other.id, pasted.transcriptId, pasteSource, [sharedId]).size, 0);

      const pasteBase = await sourcePassagesPath(server.origin, snapshot, meetingId, pasted.transcriptId, pasteSource);
      const fileBase = await sourcePassagesPath(server.origin, snapshot, meetingId, file.transcriptId, fileSource);
      assert.notEqual(pasteBase, fileBase, "each source has its own reader path");
      const pastePages = await readerPages(server.origin, pasteBase);
      const filePages = await readerPages(server.origin, fileBase);

      const pasteLinks = passageSearchLinks(snapshot, meetingId, pasted.transcriptId, pasteSource, [sharedId]);
      const fileLinks = passageSearchLinks(snapshot, meetingId, file.transcriptId, fileSource, [sharedId]);
      assert.equal(pasteLinks.size, 1);
      assert.equal(fileLinks.size, 1);
      const pasteValue = pasteLinks.get(sharedId)!;
      const fileValue = fileLinks.get(sharedId)!;
      // Two different sources, two different readers, two different targets.
      assert.notEqual(pasteValue.slice(0, pasteValue.indexOf("#")), fileValue.slice(0, fileValue.indexOf("#")));
      assert.notEqual(
        decodeURIComponent(pasteValue.slice(pasteValue.indexOf("#") + 1)),
        decodeURIComponent(fileValue.slice(fileValue.indexOf("#") + 1)),
        "each target carries its own source-qualified anchor",
      );
      await assertLookup(server.origin, pastePages, pasteSource, sharedId, pasteValue);
      await assertLookup(server.origin, filePages, fileSource, sharedId, fileValue);

      // A batch mixing the real id with an absent one keeps only the real key,
      // and repeats of the real id collapse into the one entry.
      const links = passageSearchLinks(snapshot, meetingId, pasted.transcriptId, pasteSource, [sharedId, missing, sharedId]);
      assert.equal(links.size, 1);
      assert.deepEqual([...links.keys()], [sharedId]);
      await assertLookup(server.origin, pastePages, pasteSource, sharedId, links.get(sharedId));

      // The lookups read the snapshot argument they were given and never mutate
      // it: the supplied object itself is deep-compared with its pre-lookup clone.
      assert.deepEqual(snapshot, before, "the supplied snapshot is unchanged by the lookups");
      assert.deepEqual(server.store.snapshot(), before, "the lookups wrote nothing");
    } finally {
      await server.close();
    }
  });
});
