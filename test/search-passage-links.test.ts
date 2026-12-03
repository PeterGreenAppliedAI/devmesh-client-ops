/**
 * Search bookmarks resolved with the reader's own pagination.
 *
 * `passageSearchLinks` answers where the transcript reader will show a batch of
 * stored passages. Every assertion here is checked against the real reader: the
 * test starts a loopback server over a real on-disk store, follows the source
 * row's own Passages link from the meeting page, walks that reader's `Next`
 * links to its real served pages, and compares the lookup value with the row's
 * own rendered bookmark. The destination is then fetched and must answer 200
 * with exactly one row carrying the decoded fragment's anchor.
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
import { get, renderedPassages, splitLink, unescapeHtml } from "./fixtures/transcript-http.ts";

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
  const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === transcriptId);
  assert.notEqual(transcript, undefined, "the transcript is stored");
  const source = transcript!.sources.find((candidate) => candidate.id === sourceId);
  assert.notEqual(source, undefined, "the source is stored");
  return source!.passages;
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
  readonly document: string;
  readonly rows: ReturnType<typeof renderedPassages>;
}

/**
 * The passages link a source row renders on the meeting detail page, resolved
 * to a root-relative request target. It is read from the page's own markup,
 * never built here, so a misdirected or relabelled link fails.
 */
async function sourcePassagesPath(base: string, meetingId: string, sourceId: string): Promise<string> {
  const detail = await get(base, `/meetings/${encodeURIComponent(meetingId)}`);
  assert.equal(detail.status, 200);
  for (const match of detail.body.matchAll(/<li class="card">([\s\S]*?)<\/li>/g)) {
    const inner = match[1];
    const anchors = [...inner.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((anchor) => [
      unescapeHtml(anchor[2]),
      unescapeHtml(anchor[1]),
    ]);
    const passages = anchors.find(([label]) => label === "Passages")?.[1];
    if (passages === undefined) continue;
    const resolved = splitLink(base, `/meetings/${encodeURIComponent(meetingId)}`, passages);
    // The source row whose passages link names this source is the one followed.
    const segments = resolved.path.split("/");
    assert.equal(segments.length, 8, resolved.path);
    if (segments[6] !== sourceSegment(sourceId)) continue;
    return resolved.path;
  }
  assert.fail(`the meeting page lists a Passages link for ${sourceId}`);
}

/** The one path segment the production links carry for a stored id. */
function sourceSegment(id: string): string {
  let hex = "";
  for (let index = 0; index < id.length; index += 1) hex += id.charCodeAt(index).toString(16).padStart(4, "0");
  return `~${Buffer.from(hex, "utf8").toString("base64url")}`;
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
    pages.push({ path, document: reply.body, rows: renderedPassages(reply.body) });
    const next = [...reply.body.matchAll(/<a rel="next" href="([^"]+)">Next<\/a>/g)][0];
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

/** The bookmark the given rendered row itself carries, resolved to a path+fragment. */
function rowBookmark(base: string, pagePath: string, row: { readonly link: string }): string {
  const resolved = splitLink(base, pagePath, row.link);
  assert.notEqual(resolved.fragment, "", `the row's link ${row.link} carries a fragment`);
  return `${resolved.path}#${resolved.fragment}`;
}

/**
 * Fetch one bookmark's path and assert it answers 200 with exactly one row whose
 * anchor is the decoded fragment. The fragment is never sent to the server.
 */
async function assertBookmark(base: string, bookmark: string): Promise<void> {
  const at = bookmark.indexOf("#");
  assert.ok(at > 0, `the bookmark ${bookmark} carries a fragment`);
  const path = bookmark.slice(0, at);
  const fragment = bookmark.slice(at + 1);
  const reply = await get(base, path);
  assert.equal(reply.status, 200, `${path} is readable`);
  const anchor = decodeURIComponent(fragment);
  const targets = renderedPassages(reply.body).filter((row) => row.anchor === anchor);
  assert.equal(targets.length, 1, `the fragment ${fragment} targets exactly one row at ${path}`);
  assert.ok(reply.body.includes(`id="${escapeOf(anchor)}"`), `the page carries the exact id ${anchor}`);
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

      // The real reader, walked from the source row's own link.
      const pages = await readerPages(server.origin, await sourcePassagesPath(server.origin, meetingId, sourceId));
      assert.equal(pages.length, 2, "the reader serves two pages");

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
        const bookmark = rowBookmark(server.origin, found.page.path, found.row);
        assert.equal(value, bookmark, `the lookup value is the row's own bookmark for ${passage.id}`);
        assert.equal(value!.slice(0, value!.indexOf("#")), expectedPage.path, "the page path is the reader's");
        await assertBookmark(server.origin, value!);
      }
      // Page one is the base URL, page two is the canonical `/page/2` shape.
      const base = sourcePassagesPathOf(meetingId, transcriptId, sourceId);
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
      const snapshot = server.store.snapshot();
      const passage = storedPassages(snapshot, imported.transcriptId, imported.sourceIds[0])[1];
      assert.notEqual(passage, undefined, "the second paragraph is stored");

      const pages = await readerPages(
        server.origin,
        await sourcePassagesPath(server.origin, meetingId, imported.sourceIds[0]),
      );
      assert.equal(pages.length, 2, "the pair spans two pages");
      // Each page shows one complete paragraph: one row per page, no continuation.
      for (const page of pages) {
        assert.equal(page.rows.length, 1, `${page.path} shows one complete paragraph`);
        assert.equal(page.rows[0].text, "&".repeat(30_000), `${page.path} shows the whole paragraph`);
        assert.equal(page.rows[0].anchor.includes("--"), false, `${page.path} shows no continuation`);
      }

      const links = passageSearchLinks(snapshot, meetingId, imported.transcriptId, imported.sourceIds[0], [passage.id]);
      assert.equal(links.size, 1);
      const found = findRow(pages, baseAnchor(imported.sourceIds[0], passage.id));
      assert.equal(found.page.path, pages[1].path, "the second paragraph is on page two");
      const bookmark = rowBookmark(server.origin, found.page.path, found.row);
      assert.equal(links.get(passage.id), bookmark);
      await assertBookmark(server.origin, links.get(passage.id)!);
      const reply = await get(server.origin, found.page.path);
      assert.equal(reply.status, 200, "page two answers");
      const anchor = decodeURIComponent(bookmark.slice(bookmark.indexOf("#") + 1));
      assert.equal(
        renderedPassages(reply.body).filter((row) => row.anchor === anchor).length,
        1,
        "exactly one row carries the base anchor",
      );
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

      const pages = await readerPages(server.origin, await sourcePassagesPath(server.origin, meetingId, sourceId));
      // The reader displays the long paragraph as continuations, each on its own
      // measured row, across however many pages the budget needs.
      assert.ok(pages.length >= 1, "the reader serves the continuation rows");
      const continuations = pages.flatMap((page) => page.rows.filter((row) => row.anchor.includes("--")));
      assert.ok(continuations.length >= 1, "the reader displays at least one continuation");
      assert.equal(pages[0].rows[0].anchor, baseAnchor(sourceId, passage.id), "the first row is the passage's own");
      assert.ok(pages[0].rows.length >= 1, "the base page carries rows");

      const links = passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, [passage.id]);
      assert.equal(links.size, 1, "one passage is one entry, however many rows it takes");
      const bookmark = rowBookmark(server.origin, pages[0].path, pages[0].rows[0]);
      assert.equal(links.get(passage.id), bookmark, "the value is the first row's own bookmark");
      assert.equal(bookmark.slice(0, bookmark.indexOf("#")), pages[0].path, "the base passages path");
      await assertBookmark(server.origin, bookmark);
      const reply = await get(server.origin, pages[0].path);
      assert.equal(reply.status, 200);
      assert.equal(
        renderedPassages(reply.body).filter((row) => row.anchor === baseAnchor(sourceId, passage.id)).length,
        1,
        "exactly one base-anchor target",
      );
    } finally {
      await server.close();
    }
  });

  it("scopes one shared stored passage to each source's own reader", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Shared");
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
      const pasteSource = pasted.sourceIds[pasted.sourceIds.length - 1];
      const fileSource = file.sourceIds[file.sourceIds.length - 1];
      assert.notEqual(pasteSource, fileSource, "the two originals are distinct sources");
      assert.equal(storedSource(snapshot, file.transcriptId, fileSource).format, "txt", "the second source is the TXT file");
      const pastePassages = storedPassages(snapshot, pasted.transcriptId, pasteSource);
      const filePassages = storedPassages(snapshot, file.transcriptId, fileSource);
      assert.equal(pastePassages[0].id, filePassages[0].id, "the canonical text's passage id is shared");
      const sharedId = pastePassages[0].id;
      assert.ok(sharedId.includes("/"), "a stored passage id carries its source prefix's slash");

      const pastePages = await readerPages(server.origin, await sourcePassagesPath(server.origin, meetingId, pasteSource));
      const filePages = await readerPages(server.origin, await sourcePassagesPath(server.origin, meetingId, fileSource));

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

      const pasteRow = findRow(pastePages, baseAnchor(pasteSource, sharedId));
      const fileRow = findRow(filePages, baseAnchor(fileSource, sharedId));
      assert.equal(pasteValue, rowBookmark(server.origin, pasteRow.page.path, pasteRow.row));
      assert.equal(fileValue, rowBookmark(server.origin, fileRow.page.path, fileRow.row));
      await assertBookmark(server.origin, pasteValue);
      await assertBookmark(server.origin, fileValue);
    } finally {
      await server.close();
    }
  });

  it("returns empty maps for anything it cannot reach and leaves the snapshot untouched", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Reachable");
      // A second, unrelated meeting with no source at all.
      const other = await server.store.createMeeting({
        clientId: server.store.snapshot().clients[0].id,
        engagementId: server.store.snapshot().engagements[0].id,
        title: "Unrelated",
        date: "2026-09-10",
        notes: "Notes.",
      });
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: SHARED_PASTE });
      const sourceId = imported.sourceIds[0];

      const snapshot = server.store.snapshot();
      const clone = JSON.parse(JSON.stringify(snapshot));
      const real = storedPassages(snapshot, imported.transcriptId, sourceId)[0].id;
      const missing = "sha256:" + "0".repeat(64) + "/p9";

      assert.equal(passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, []).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, [missing]).size, 0);
      assert.equal(passageSearchLinks(snapshot, "no-such-meeting", imported.transcriptId, sourceId, [real]).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, "sha256:" + "0".repeat(64), sourceId, [real]).size, 0);
      assert.equal(passageSearchLinks(snapshot, meetingId, imported.transcriptId, "source-9", [real]).size, 0);
      // The real source asked for under another existing meeting is a mismatched
      // reference: the transcript does not belong to that meeting.
      assert.equal(passageSearchLinks(snapshot, other.id, imported.transcriptId, sourceId, [real]).size, 0);

      // A batch mixing the real id with an absent one keeps only the real key,
      // and repeats of the real id collapse into the one entry.
      const links = passageSearchLinks(snapshot, meetingId, imported.transcriptId, sourceId, [real, missing, real]);
      assert.equal(links.size, 1);
      assert.deepEqual([...links.keys()], [real]);
      assert.deepEqual(JSON.parse(JSON.stringify(server.store.snapshot())), clone, "the snapshot is unchanged");

      const pages = await readerPages(server.origin, await sourcePassagesPath(server.origin, meetingId, sourceId));
      const found = findRow(pages, baseAnchor(sourceId, real));
      const bookmark = rowBookmark(server.origin, found.page.path, found.row);
      assert.equal(links.get(real), bookmark);
      await assertBookmark(server.origin, bookmark);
      assert.deepEqual(JSON.parse(JSON.stringify(server.store.snapshot())), clone, "the lookups wrote nothing");
    } finally {
      await server.close();
    }
  });
});

/** The base passages path of one source, built from stored ids for shape checks. */
function sourcePassagesPathOf(meetingId: string, transcriptId: string, sourceId: string): string {
  return (
    `/meetings/${sourceSegment(meetingId)}` +
    `/transcripts/${sourceSegment(transcriptId)}` +
    `/sources/${sourceSegment(sourceId)}/passages`
  );
}
