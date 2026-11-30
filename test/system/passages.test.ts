/**
 * System-level checks for a source's bounded passages pages over the real
 * application. Each check starts the application's own source in a disposable
 * child over a synthetic workspace, follows the hrefs the pages actually render
 * and reads the returned documents and their complete UTF-8 byte counts.
 *
 * The fixtures are synthetic: a small source that fits one page, a 45-passage
 * source that spans several pages, and one 2 MiB source with HTML-sensitive and
 * supplementary characters that must be split into continuations. Storage is
 * compared before and after read-only navigation, and the three timed GETs are
 * measured separately through their final byte.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { openStore } from "../../src/store.ts";
import { transcriptService, type TranscriptSourceRead } from "../../src/transcript-store.ts";
import type { Passage } from "../../src/transcript.ts";
import { get, sourceRows, splitLink, unescapeHtml } from "../fixtures/transcript-http.ts";
import { startDocxServer, type DocxTestServer } from "./harness.ts";

const PAGE_BYTE_LIMIT = 256 * 1024;
const PAGE_ROW_LIMIT = 20;
const TIMING_LIMIT_MS = 1000;
const TARGET_MS = 300;
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Synthetic sources and their committed reads
// ---------------------------------------------------------------------------

interface SeededSource {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly filename: string;
  readonly format: string;
  readonly text: string;
  readonly passages: readonly Passage[];
}

/** The source id encoded as one path segment by the production link rules. */
function segment(id: string): string {
  let hex = "";
  for (let index = 0; index < id.length; index += 1) {
    hex += id.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return `~${Buffer.from(hex, "utf8").toString("base64url")}`;
}

/** A deterministic single-passage text of about two MiB with tricky characters. */
function longText(): string {
  const block = 'A < B & C "D" \'E\' 😀 漢字. ';
  const repeats = Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(block, "utf8"));
  return `${block.repeat(repeats)}END😀`;
}

/** Import one pasted source into its meeting and read back its verified passages. */
async function pasteSource(
  store: Awaited<ReturnType<typeof openStore>>,
  engagementId: string,
  meetingId: string,
  text: string,
): Promise<SeededSource> {
  const service = transcriptService(store);
  const imported = await service.importTranscript({ kind: "paste", text }, { meetingId });
  const read = await service.readSource(imported.transcript.id, imported.sourceIds[0], engagementId);
  return seededFromRead(read);
}

/** Import one file source into its meeting and read back its verified passages. */
async function fileSource(
  store: Awaited<ReturnType<typeof openStore>>,
  engagementId: string,
  meetingId: string,
  filename: string,
  text: string,
): Promise<SeededSource> {
  const service = transcriptService(store);
  const imported = await service.importTranscript(
    { kind: "file", bytes: encoder.encode(text), filename },
    { meetingId },
  );
  const read = await service.readSource(imported.transcript.id, imported.sourceIds[0], engagementId);
  return seededFromRead(read);
}

function seededFromRead(read: TranscriptSourceRead): SeededSource {
  return {
    meetingId: read.meetingId,
    transcriptId: read.transcriptId,
    sourceId: read.sourceId,
    filename: read.filename,
    format: read.format,
    text: read.extractedText,
    passages: read.passages,
  };
}

async function createMeeting(
  store: Awaited<ReturnType<typeof openStore>>,
  parents: { readonly clientId: string; readonly engagementId: string },
  title: string,
  date: string,
): Promise<string> {
  const meeting = await store.createMeeting({ ...parents, title, date });
  return meeting.id;
}

// ---------------------------------------------------------------------------
// Reading rendered pages
// ---------------------------------------------------------------------------

interface RenderedRow {
  readonly anchor: string;
  readonly text: string;
  readonly passageId: string;
  readonly citationStart: number;
  readonly citationEnd: number;
  readonly displayStart: number;
  readonly displayEnd: number;
  readonly position: string;
  readonly location: string;
  readonly continuation: string;
  readonly link: string;
}

/** The quotation rows a passages document renders, read from its own markup. */
function renderedRows(document: string): RenderedRow[] {
  const rows: RenderedRow[] = [];
  for (const match of document.matchAll(/<li class="passage" id="([^"]+)">([\s\S]*?)<\/li>/g)) {
    const inner = match[2];
    const text = /<p class="passage-text">([\s\S]*?)<\/p>/.exec(inner);
    assert.notEqual(text, null, "a row shows its quote");
    const passageId = /<span class="passage-id">passage ([\s\S]*?)<\/span>/.exec(inner);
    assert.notEqual(passageId, null, "a row identifies its stored passage");
    const citation = /<span class="citation">citation range (\d+)–(\d+)<\/span>/.exec(inner);
    assert.notEqual(citation, null, "a row shows its stored citation range");
    const display = /<span class="displayed-range">displayed range (\d+)–(\d+) \(UTF-16/.exec(inner);
    assert.notEqual(display, null, "a row shows its displayed range");
    const position = /<span class="position">([\s\S]*?)<\/span>/.exec(inner);
    assert.notEqual(position, null, "a row shows its stored position");
    const location = /<span class="location">([\s\S]*?)<\/span>/.exec(inner);
    const continuation = /<span class="continuation">([\s\S]*?)<\/span>/.exec(inner);
    const link = /<a class="passage-link" href="([^"]+)">/.exec(inner);
    assert.notEqual(link, null, "a row renders its bookmark link");
    rows.push({
      anchor: unescapeHtml(match[1]),
      text: unescapeHtml(text![1]),
      passageId: unescapeHtml(passageId![1]),
      citationStart: Number(citation![1]),
      citationEnd: Number(citation![2]),
      displayStart: Number(display![1]),
      displayEnd: Number(display![2]),
      position: unescapeHtml(position![1]),
      location: location === null ? "" : unescapeHtml(location[1]),
      continuation: continuation === null ? "" : unescapeHtml(continuation[1]),
      link: unescapeHtml(link![1]),
    });
  }
  return rows;
}

/** The href of a rendered pager link, or null when that direction is absent. */
function pagerHref(document: string, rel: "prev" | "next"): string | null {
  const match = new RegExp(`<a rel="${rel}" href="([^"]+)">`).exec(document);
  return match === null ? null : unescapeHtml(match[1]);
}

interface RenderedPage {
  readonly path: string;
  readonly bytes: number;
  readonly document: string;
  readonly rows: readonly RenderedRow[];
  readonly previous: string | null;
  readonly next: string | null;
}

/** Fetch one passages page and read its rows and pager from its own markup. */
async function passagesPage(origin: string, path: string): Promise<RenderedPage> {
  const reply = await get(origin, path);
  assert.equal(reply.status, 200, `${path} is readable: ${reply.body.slice(0, 300)}`);
  assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
  return {
    path,
    bytes: reply.bytes.byteLength,
    document: reply.body,
    rows: renderedRows(reply.body),
    previous: pagerHref(reply.body, "prev"),
    next: pagerHref(reply.body, "next"),
  };
}

/** Follow the rendered Next links from page one to the final page. */
async function followAllPages(origin: string, firstPath: string): Promise<RenderedPage[]> {
  const pages: RenderedPage[] = [];
  const seen = new Set<string>();
  let path: string | null = firstPath;
  while (path !== null) {
    assert.equal(seen.has(path), false, `the paging links never loop back to ${path}`);
    seen.add(path);
    pages.push(await passagesPage(origin, path));
    assert.ok(pages.length <= 100, "the source pages within a bounded number of pages");
    path = pages[pages.length - 1].next;
  }
  return pages;
}

/** The first source row a meeting's detail page renders. */
async function onlySourceRow(origin: string, meetingId: string): Promise<ReturnType<typeof sourceRows>[number]> {
  const detail = await get(origin, `/meetings/${encodeURIComponent(meetingId)}`);
  assert.equal(detail.status, 200);
  const rows = sourceRows(detail.body);
  assert.equal(rows.length, 1, "the meeting lists exactly one source");
  return rows[0];
}

/** Measure one GET from before the request until its final response byte. */
async function timedGet(origin: string, path: string): Promise<{ readonly reply: Awaited<ReturnType<typeof get>>; readonly elapsed: number }> {
  const started = performance.now();
  const reply = await get(origin, path);
  const elapsed = performance.now() - started;
  return { reply, elapsed };
}

// ---------------------------------------------------------------------------
// Storage snapshots
// ---------------------------------------------------------------------------

function workspaceSnapshot(directory: string): { workspace: Buffer; originals: { name: string; bytes: Buffer }[] } {
  const workspace = readFileSync(join(directory, "workspace.json"));
  const originalsDirectory = join(directory, "originals");
  const originals = existsSync(originalsDirectory)
    ? readdirSync(originalsDirectory)
        .sort()
        .map((name) => ({ name, bytes: readFileSync(join(originalsDirectory, name)) }))
    : [];
  return { workspace, originals };
}

function assertWorkspaceUnchanged(
  before: { workspace: Buffer; originals: { name: string; bytes: Buffer }[] },
  after: { workspace: Buffer; originals: { name: string; bytes: Buffer }[] },
): void {
  assert.deepEqual(after.workspace, before.workspace, "workspace.json is unchanged");
  assert.deepEqual(after.originals, before.originals, "the originals directory is unchanged");
}

// ---------------------------------------------------------------------------
// The shared child with a small, many-passage and two-MiB source
// ---------------------------------------------------------------------------

interface MainSeed {
  readonly small: SeededSource;
  readonly many: SeededSource;
  readonly long: SeededSource;
}

let mainServer: DocxTestServer | null = null;
let main: MainSeed;

before(async () => {
  mainServer = await startDocxServer(async (directory) => {
    const store = await openStore(directory);
    try {
      const client = await store.createClient({ name: "Synthetic Client" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Synthetic Engagement" });
      const parents = { clientId: client.id, engagementId: engagement.id };
      const smallMeeting = await createMeeting(store, parents, "Small source", "2026-03-01");
      const manyMeeting = await createMeeting(store, parents, "Many passages", "2026-03-02");
      const longMeeting = await createMeeting(store, parents, "Long source", "2026-03-03");
      const small = await pasteSource(
        store,
        engagement.id,
        smallMeeting,
        'Small source: Alice said "Hello" & <goodbye>.',
      );
      const manyText = Array.from(
        { length: 45 },
        (_, index) => `Passage ${index + 1}: quote <${index + 1}> & "quoted" 😀.`,
      ).join("\n\n");
      const many = await pasteSource(store, engagement.id, manyMeeting, manyText);
      const long = await pasteSource(store, engagement.id, longMeeting, longText());
      main = { small, many, long };
    } finally {
      await store.close();
    }
  });
});

after(async () => {
  await mainServer?.cleanup();
});

function origin(): string {
  assert.notEqual(mainServer, null);
  const value = mainServer!.origin;
  assert.notEqual(value, null);
  return value;
}

// ---------------------------------------------------------------------------
// Acceptance rows 1-7 and 10-12
// ---------------------------------------------------------------------------

describe("system passages pages: one bounded range at a time", () => {
  it("row 1: a verified source that fits one page shows its source and ordered quotations with no paging links", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.small.meetingId);
    const page = await passagesPage(base, row.passages);
    assert.equal(page.rows.length, main.small.passages.length, "every stored passage is shown once");
    assert.deepEqual(page.rows.map((candidate) => candidate.text), main.small.passages.map((p) => p.text));
    assert.equal(page.rows[0].citationStart, main.small.passages[0].range.start);
    assert.equal(page.rows[0].citationEnd, main.small.passages[0].range.end);
    assert.ok(page.document.includes(row.filename), "the source filename is shown");
    assert.ok(page.document.includes(`(${main.small.format})`), "the stored format is shown");
    assert.equal(page.previous, null, "page one has no Previous link");
    assert.equal(page.next, null, "a one-page source has no Next link");
    assert.equal(page.document.includes('class="pager"'), false, "no paging navigation at all");
  });

  it("row 2: a multi-page source serves page one at the base URL and /page/1 with a Next link to page two", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const fromBase = await passagesPage(base, row.passages);
    assert.equal(fromBase.rows.length, 20, "page one holds its bounded row count");
    assert.equal(fromBase.previous, null);
    assert.equal(fromBase.next, `${row.passages}/page/2`, "Next names the second page canonically");
    const fromOne = await passagesPage(base, `${row.passages}/page/1`);
    assert.deepEqual(fromOne.rows.map((candidate) => candidate.text), fromBase.rows.map((candidate) => candidate.text));
    assert.equal(fromOne.next, fromBase.next, "the base and /page/1 render the same page-one navigation");
  });

  it("row 3: following Next and Previous opens adjacent ranges without missing or repeated quotation text", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const before = workspaceSnapshot(mainServer!.directory);
    const pages = await followAllPages(base, row.passages);
    assert.deepEqual(pages.map((page) => page.rows.length), [20, 20, 5], "three bounded pages in stored order");
    assert.equal(pages[1].previous, row.passages, "the second page's Previous link uses the page-one base URL");
    assert.equal(pages[1].next, `${row.passages}/page/3`);
    assert.equal(pages[2].next, null, "the final page has no Next link");
    assert.deepEqual(
      pages.flatMap((page) => page.rows.map((candidate) => candidate.text)),
      main.many.passages.map((passage) => passage.text),
      "the pages reconstruct the stored quotations without a gap or a repeat",
    );
    assert.deepEqual(
      pages.flatMap((page) => page.rows.map((candidate) => [candidate.passageId, candidate.citationStart, candidate.citationEnd])),
      main.many.passages.map((passage) => [passage.id, passage.range.start, passage.range.end]),
      "each row keeps its stored passage identity and citation range",
    );
    const back = await passagesPage(base, pages[1].previous!);
    assert.deepEqual(back.rows.map((candidate) => candidate.text), pages[0].rows.map((candidate) => candidate.text));
    assertWorkspaceUnchanged(before, workspaceSnapshot(mainServer!.directory));
  });

  it("row 4: the final page shows the remaining text and Previous, and has no further Next link", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const pages = await followAllPages(base, row.passages);
    const final = pages[pages.length - 1];
    assert.equal(final.next, null, "there is no Next link after the final page");
    assert.equal(final.previous, pages[pages.length - 2].path, "the final page links back to the adjacent page");
    assert.deepEqual(
      final.rows.map((candidate) => candidate.text),
      main.many.passages.slice(40).map((passage) => passage.text),
      "the final page holds the remaining five quotations",
    );
  });

  it("row 5: continuations of one long passage reconstruct its exact quotation and identify every range", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.long.meetingId);
    const pages = await followAllPages(base, row.passages);
    const rows = pages.flatMap((page) => page.rows);
    assert.ok(rows.length > 1, "the long passage is split into continuations");
    assert.ok(rows.some((candidate) => candidate.continuation !== ""), "continuation rows are labelled");
    const stored = main.long.passages[0];
    assert.equal(rows.map((candidate) => candidate.text).join(""), stored.text, "the parts reconstruct the exact stored quotation");
    let cursor = stored.range.start;
    for (const candidate of rows) {
      assert.equal(candidate.passageId, stored.id, "every part names its stored passage");
      assert.equal(candidate.citationStart, stored.range.start, "every part keeps the stored citation range");
      assert.equal(candidate.citationEnd, stored.range.end);
      assert.equal(candidate.position, `line ${stored.location.line}, column ${stored.location.column}`);
      assert.equal(candidate.displayStart, cursor, "the displayed ranges are contiguous");
      assert.ok(candidate.displayEnd > candidate.displayStart);
      assert.equal(candidate.text, stored.text.slice(candidate.displayStart - stored.range.start, candidate.displayEnd - stored.range.start));
      cursor = candidate.displayEnd;
    }
    assert.equal(cursor, stored.range.end, "the displayed ranges cover the whole citation range");
  });

  it("row 6: the 2 MiB source serves first, middle and final pages within size, row and timing limits", async (t) => {
    const base = origin();
    const row = await onlySourceRow(base, main.long.meetingId);
    const pages = await followAllPages(base, row.passages);
    const middleIndex = Math.floor((pages.length - 1) / 2);
    const selected = [
      { label: "first", page: pages[0] },
      { label: "middle", page: pages[middleIndex] },
      { label: "final", page: pages[pages.length - 1] },
    ];
    for (const { label, page } of selected) {
      const { reply, elapsed } = await timedGet(base, page.path);
      assert.equal(reply.status, 200, `${label} page is served`);
      const rows = renderedRows(reply.body);
      assert.ok(rows.length <= PAGE_ROW_LIMIT, `${label} page has ${rows.length} rows`);
      assert.ok(reply.bytes.byteLength <= PAGE_BYTE_LIMIT, `${label} page is ${reply.bytes.byteLength} bytes`);
      const stored = main.long.passages[0];
      for (const candidate of rows) {
        assert.equal(candidate.passageId, stored.id);
        assert.equal(candidate.citationStart, stored.range.start);
        assert.equal(candidate.citationEnd, stored.range.end);
        assert.equal(
          candidate.text,
          stored.text.slice(candidate.displayStart - stored.range.start, candidate.displayEnd - stored.range.start),
          `${label} page quotes the exact stored range ${candidate.displayStart}–${candidate.displayEnd}`,
        );
      }
      t.diagnostic(
        `${label} page GET ${elapsed.toFixed(1)} ms; under ${TARGET_MS} ms: ${elapsed < TARGET_MS ? "yes" : "no"}; ` +
          `passes ${TIMING_LIMIT_MS} ms: ${elapsed <= TIMING_LIMIT_MS ? "yes" : "no"}`,
      );
      assert.ok(elapsed <= TIMING_LIMIT_MS, `${label} page GET took ${elapsed.toFixed(1)} ms`);
    }
  });

  it("row 7: page numbers outside the grammar or past the final page answer 404", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const pages = await followAllPages(base, row.passages);
    const finalPage = pages.length;
    const outside = [
      `${row.passages}/page/0`,
      `${row.passages}/page/01`,
      `${row.passages}/page/+1`,
      `${row.passages}/page/-1`,
      `${row.passages}/page/1.0`,
      `${row.passages}/page/%31`,
      `${row.passages}/page/1%32`,
      `${row.passages}/page/999999999999999999999`,
      `${row.passages}/page/${finalPage + 1}`,
    ];
    for (const path of outside) {
      const reply = await get(base, path);
      assert.equal(reply.status, 404, path);
      assert.equal(reply.body.trim(), "Not found.", path);
      for (const passage of main.many.passages) {
        assert.equal(reply.body.includes(passage.text), false, `${path} exposes no quotation`);
      }
    }
  });

  it("row 10: a bookmark for a later-page passage or continuation opens its containing page and row", async () => {
    const base = origin();
    const manyRow = await onlySourceRow(base, main.many.meetingId);
    const pageTwo = await passagesPage(base, `${manyRow.passages}/page/2`);
    const bookmark = pageTwo.rows[0];
    const resolved = splitLink(base, pageTwo.path, bookmark.link);
    assert.equal(resolved.path, pageTwo.path, "the bookmark names the containing page");
    assert.notEqual(resolved.fragment, "");
    const opened = await passagesPage(base, resolved.path);
    const matches = opened.rows.filter((candidate) => candidate.anchor === decodeURIComponent(resolved.fragment));
    assert.equal(matches.length, 1, "the fragment identifies exactly one displayed row");
    assert.equal(matches[0].text, bookmark.text);

    const longRow = await onlySourceRow(base, main.long.meetingId);
    const longSecond = await passagesPage(base, `${longRow.passages}/page/2`);
    const continuation = longSecond.rows.find((candidate) => candidate.continuation !== "");
    assert.notEqual(continuation, undefined, "the second page shows a continuation row");
    const continuationLink = splitLink(base, longSecond.path, continuation!.link);
    assert.equal(continuationLink.path, longSecond.path);
    const continuationPage = await passagesPage(base, continuationLink.path);
    const continuationMatches = continuationPage.rows.filter(
      (candidate) => candidate.anchor === decodeURIComponent(continuationLink.fragment),
    );
    assert.equal(continuationMatches.length, 1);
    assert.equal(continuationMatches[0].text, continuation!.text);
  });

  it("row 11: a legacy bookmark at the base URL opens page one and reaches an off-page passage through Next", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const one = await passagesPage(base, row.passages);
    assert.equal(one.rows[0].anchor, one.rows[0].anchor);
    assert.ok(one.document.includes(`id="${unescapeHtml(one.rows[0].anchor)}"`), "an on-page passage keeps its fragment target");
    const all = await followAllPages(base, row.passages);
    const offPage = all[1].rows[0];
    assert.equal(one.document.includes(`id="${unescapeHtml(offPage.anchor)}"`), false, "the off-page passage is not on page one");
    let page = one;
    let found = false;
    while (!found) {
      found = page.rows.some((candidate) => candidate.anchor === offPage.anchor);
      if (found) break;
      assert.notEqual(page.next, null, "the off-page passage remains reachable through Next");
      page = await passagesPage(base, page.next!);
    }
    assert.equal(found, true, "the legacy bookmark is reachable through the rendered Next links");
  });

  it("row 12: a POST to a valid passages page answers 405 and changes no workspace data", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const before = workspaceSnapshot(mainServer!.directory);
    const body = Buffer.from("note=hello", "utf8");
    const url = new URL(base);
    const reply = await new Promise<{ status: number; bytes: Buffer; body: string; headers: Record<string, string | string[] | undefined> }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: url.hostname,
            port: Number(url.port),
            method: "POST",
            path: row.passages,
            agent: false,
            headers: {
              host: url.host,
              origin: url.origin,
              "content-type": "application/x-www-form-urlencoded",
              "content-length": String(body.byteLength),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              const bytes = Buffer.concat(chunks);
              resolve({ status: res.statusCode ?? 0, bytes, body: bytes.toString("utf8"), headers: res.headers });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(body);
      },
    );
    assert.equal(reply.status, 405);
    assert.equal(reply.body.trim(), "Method not allowed.");
    assertWorkspaceUnchanged(before, workspaceSnapshot(mainServer!.directory));
  });
});

// ---------------------------------------------------------------------------
// Row 8: cross-meeting and foreign references
// ---------------------------------------------------------------------------

describe("system passages pages: foreign references", () => {
  it("row 8: missing, noncanonical or cross-meeting references answer 404 with no quotation", async () => {
    let server: DocxTestServer | null = null;
    let firstMeeting = "";
    let foreignMeeting = "";
    let firstQuote = "";
    let foreignQuote = "";
    let foreignHash = "";
    try {
      server = await startDocxServer(async (directory) => {
        const store = await openStore(directory);
        try {
          const client = await store.createClient({ name: "Synthetic Client" });
          const engagement = await store.createEngagement({ clientId: client.id, name: "Synthetic Engagement" });
          const parents = { clientId: client.id, engagementId: engagement.id };
          firstMeeting = await createMeeting(store, parents, "First", "2026-04-01");
          foreignMeeting = await createMeeting(store, parents, "Foreign", "2026-04-02");
          firstQuote = "First meeting's own quotation.";
          foreignQuote = "Foreign meeting's unreadable quotation.";
          await pasteSource(store, engagement.id, firstMeeting, firstQuote);
          const foreign = await fileSource(store, engagement.id, foreignMeeting, "foreign.txt", foreignQuote);
          const saved = JSON.parse(readFileSync(join(directory, "workspace.json"), "utf8")) as {
            transcripts?: { meetingId?: string; sources?: { id?: string; originalSha256?: string }[] }[];
          };
          for (const transcript of saved.transcripts ?? []) {
            if (transcript.meetingId !== foreignMeeting) continue;
            for (const source of transcript.sources ?? []) {
              if (source.id === foreign.sourceId && source.originalSha256 !== undefined) {
                foreignHash = source.originalSha256;
              }
            }
          }
          assert.notEqual(foreignHash, "");
        } finally {
          await store.close();
        }
      });
      const base = server.origin;
      assert.notEqual(base, null);
      const firstRow = await onlySourceRow(base!, firstMeeting);
      const foreignRow = await onlySourceRow(base!, foreignMeeting);
      // The foreign original is made unreadable before any mismatched request.
      rmSync(join(server.directory, "originals", foreignHash));
      const firstParts = firstRow.passages.split("/");
      const foreignParts = foreignRow.passages.split("/");
      const paths = [
        `/meetings/${firstParts[2]}/transcripts/${foreignParts[4]}/sources/${foreignParts[6]}/passages`,
        `/meetings/${foreignParts[2]}/transcripts/${firstParts[4]}/sources/${firstParts[6]}/passages/page/1`,
        `/meetings/${firstParts[2]}/transcripts/${firstParts[4]}/sources/${foreignParts[6]}/passages`,
        `/meetings/${segment("no-such-meeting")}/transcripts/${firstParts[4]}/sources/${firstParts[6]}/passages`,
        `/meetings/${encodeURIComponent(firstMeeting)}/transcripts/${firstParts[4]}/sources/${firstParts[6]}/passages`,
        `/meetings/${firstParts[2].replace("~", "%7E")}/transcripts/${firstParts[4]}/sources/${firstParts[6]}/passages`,
      ];
      for (const path of paths) {
        const reply = await get(base!, path);
        assert.equal(reply.status, 404, path);
        assert.equal(reply.body.trim(), "Not found.", path);
        assert.equal(reply.body.includes(firstQuote), false, `${path} exposes no first quotation`);
        assert.equal(reply.body.includes(foreignQuote), false, `${path} exposes no foreign quotation`);
      }
    } finally {
      await server?.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Row 9: broken referenced originals
// ---------------------------------------------------------------------------

describe("system passages pages: a broken referenced original", () => {
  it("row 9: missing, unreadable, wrong-length and hash-failing originals answer a generic 500 with no quotation", async () => {
    interface BrokenCase {
      readonly meetingId: string;
      readonly filename: string;
      readonly text: string;
      readonly hash: string;
      readonly length: number;
    }
    let server: DocxTestServer | null = null;
    const cases: BrokenCase[] = [];
    try {
      server = await startDocxServer(async (directory) => {
        const store = await openStore(directory);
        try {
          const client = await store.createClient({ name: "Synthetic Client" });
          const engagement = await store.createEngagement({ clientId: client.id, name: "Synthetic Engagement" });
          const parents = { clientId: client.id, engagementId: engagement.id };
          const labels = ["missing", "unreadable", "wrong length", "hash"];
          for (const [index, label] of labels.entries()) {
            const meetingId = await createMeeting(store, parents, `${label} original`, `2026-05-0${index + 1}`);
            const text = `Synthetic ${label} original quotation ${index + 1}.`;
            const source = await fileSource(store, engagement.id, meetingId, `${label.replace(" ", "-")}.txt`, text);
            const saved = JSON.parse(readFileSync(join(directory, "workspace.json"), "utf8")) as {
              transcripts?: { meetingId?: string; sources?: { id?: string; originalSha256?: string; originalLength?: number }[] }[];
            };
            let hash = "";
            let length = 0;
            for (const transcript of saved.transcripts ?? []) {
              if (transcript.meetingId !== meetingId) continue;
              for (const candidate of transcript.sources ?? []) {
                if (candidate.id === source.sourceId) {
                  hash = candidate.originalSha256 ?? "";
                  length = candidate.originalLength ?? 0;
                }
              }
            }
            assert.notEqual(hash, "");
            cases.push({ meetingId, filename: source.filename, text, hash, length });
          }
        } finally {
          await store.close();
        }
      });
      const base = server.origin;
      assert.notEqual(base, null);
      const originals = join(server.directory, "originals");
      const [missing, unreadable, wrongLength, failingHash] = cases;
      rmSync(join(originals, missing.hash));
      rmSync(join(originals, unreadable.hash));
      mkdirSync(join(originals, unreadable.hash));
      truncateSync(join(originals, wrongLength.hash), Math.max(1, Math.floor(wrongLength.length / 2)));
      writeFileSync(join(originals, failingHash.hash), Buffer.alloc(failingHash.length, 0x42));
      for (const broken of cases) {
        const row = await onlySourceRow(base!, broken.meetingId);
        assert.equal(row.filename, broken.filename);
        const reply = await get(base!, row.passages);
        assert.equal(reply.status, 500, `${broken.filename} answers the generic failure`);
        assert.equal(reply.body.trim(), "An unexpected error occurred.");
        assert.equal(reply.body.includes(broken.text), false, "the failed page exposes no quotation");
        assert.equal(String(reply.headers["content-type"]), "text/plain; charset=utf-8");
        assert.equal(reply.headers["cache-control"], "no-store");
      }
      // The same broken sources answer the same generic failure for a page
      // beyond page one: the read is still refused before any page is selected.
      const row = await onlySourceRow(base!, cases[0].meetingId);
      const reply = await get(base!, `${row.passages}/page/2`);
      assert.equal(reply.status, 500);
      assert.equal(reply.body.trim(), "An unexpected error occurred.");
    } finally {
      await server?.cleanup();
    }
  });
});
