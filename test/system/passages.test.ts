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
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "../../src/store.ts";
import { passagesSection, sourcePageHref } from "../../src/transcript-source-pages.ts";
import { transcriptService, type TranscriptSourceRead } from "../../src/transcript-store.ts";
import type { Passage } from "../../src/transcript.ts";
import { layoutContextFor } from "../../src/layout.ts";
import { renderPage } from "../../src/html.ts";
import { get, sourceRows, splitLink, unescapeHtml } from "../fixtures/transcript-http.ts";
import { readTranscript } from "../transcript-page.ts";
import { startChildServer, startDocxServer, type ChildServer, type DocxTestServer } from "./harness.ts";

const PAGE_BYTE_LIMIT = 256 * 1024;
const PAGE_ROW_LIMIT = 20;
const TIMING_LIMIT_MS = 1000;
const TARGET_MS = 300;
const CONTENT_BYTE_LIMIT = 2 * 1024 * 1024;
const MANY_PASSAGE_COUNT = 405;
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

/** The pre-change fragment spelling, built independently from stored ids. */
function legacyAnchor(sourceId: string, passageId: string): string {
  const unitHex = (value: string): string => {
    let hex = "";
    for (let index = 0; index < value.length; index += 1) {
      hex += value.charCodeAt(index).toString(16).padStart(4, "0");
    }
    return hex;
  };
  return `passage-${unitHex(sourceId)}-${unitHex(passageId)}`;
}

/** A deterministic single-passage text of exactly two MiB with tricky characters. */
function longText(): string {
  const block = 'A < B & C "D" \'E\' 😀 漢字. ';
  const repeats = Math.floor(CONTENT_BYTE_LIMIT / Buffer.byteLength(block, "utf8"));
  const body = block.repeat(repeats);
  return body + "A".repeat(CONTENT_BYTE_LIMIT - Buffer.byteLength(body, "utf8"));
}

/** Pad one synthetic passage to an exact UTF-8 byte length with ASCII text. */
function paddedPassage(header: string, byteLength: number): string {
  const headerBytes = Buffer.byteLength(header, "utf8");
  assert.ok(headerBytes <= byteLength, "a synthetic passage has room for its header");
  return header + "x".repeat(byteLength - headerBytes);
}

/** A deterministic text of 21 short single-row passages, one per paragraph. */
function twentyOneText(): string {
  const passages: string[] = [];
  for (let index = 1; index <= 21; index += 1) {
    passages.push(`Point ${index}: a short agreed note.`);
  }
  return passages.join("\n\n");
}

/** A deterministic many-passage text of exactly two MiB. */
function manyText(): string {
  const separator = "\n\n";
  const separatorBytes = Buffer.byteLength(separator, "utf8");
  const fixedBytes = Math.floor(
    (CONTENT_BYTE_LIMIT - separatorBytes * (MANY_PASSAGE_COUNT - 1)) / MANY_PASSAGE_COUNT,
  );
  const passages: string[] = [];
  for (let index = 1; index < MANY_PASSAGE_COUNT; index += 1) {
    passages.push(paddedPassage(`Passage ${index}: quote <${index}> & "quoted" 😀 `, fixedBytes));
  }
  const used = passages.reduce((total, passage) => total + Buffer.byteLength(passage, "utf8"), 0) +
    separatorBytes * (MANY_PASSAGE_COUNT - 1);
  passages.push(
    paddedPassage(
      `Passage ${MANY_PASSAGE_COUNT}: quote <${MANY_PASSAGE_COUNT}> & "quoted" 😀 `,
      CONTENT_BYTE_LIMIT - used,
    ),
  );
  const text = passages.join(separator);
  assert.equal(Buffer.byteLength(text, "utf8"), CONTENT_BYTE_LIMIT);
  return text;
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

/**
 * The calibration of the exact-fit fixture, and its paired overflow text.
 *
 * The fixture is measured with the fit meeting's own id and with synthetic
 * transcript, source and passage ids whose spellings are exactly as long as
 * the ones the store will assign (64 hex digits each), so the document the
 * planner measures is byte-for-byte the document the server later serves. Two
 * independent ASCII knobs size it: the whole source is two stored passages,
 * each of which fits one page on its own, and the last passage is padded to the
 * largest length the one-page plan still accepts. Whatever slack that leaves
 * between the measured document and the page limit is then taken up on the
 * first passage, one ASCII byte at a time, so the served document reaches the
 * limit exactly instead of approximately: the plan's own row accounting sums to
 * the one-page allowance, and equality is accepted.
 */
interface FittingFixture {
  /** The text whose complete one-page document is exactly the page byte limit. */
  readonly fitText: string;
  /** The same text with one more ASCII byte on the last passage. */
  readonly overflowText: string;
  /** The exact byte count the calibration predicts for the served fit document. */
  readonly expectedBytes: number;
}

/** The first passage's own text before it is padded to take up the slack. */
const FITTING_FIRST_PASSAGE = "Row one: a short agreed note.";

/**
 * Calibrate the exact-fit fixture against the actual one-page markup and shell
 * of one meeting. Every measurement is the page the reader serves (its own
 * header, rows and shell, with the real meeting id), so the prediction and the
 * served response cannot drift apart; the lengths of the synthetic ids match
 * the lengths the store assigns, so no id can silently resize the measurement.
 */
function fittingFixture(
  store: Awaited<ReturnType<typeof openStore>>,
  meetingId: string,
): FittingFixture {
  const fakeTranscriptId = `sha256:${"a".repeat(64)}`;
  const fakeSourceId = `${"b".repeat(64)}.paste.${"c".repeat(64)}`;
  // A stored passage id keeps the transcript identity, not the source identity.
  const fakePassageId = `${fakeTranscriptId}/p1`;
  const fakeSecondPassageId = `${fakeTranscriptId}/p2`;
  const layout = layoutContextFor(
    sourcePageHref(meetingId, fakeTranscriptId, fakeSourceId, 1),
    store.snapshot(),
  );
  /** Measure the served page-one document for one pair of ASCII paddings. */
  const measure = (firstPad: number, lastPad: number) => {
    const first = FITTING_FIRST_PASSAGE + "x".repeat(firstPad);
    const last = "A".repeat(lastPad);
    const firstLength = first.length;
    const lastStart = firstLength + 2;
    const text = `${first}\n\n${last}`;
    const read: TranscriptSourceRead = {
      transcriptId: fakeTranscriptId,
      engagementId: "engagement",
      meetingId,
      sourceId: fakeSourceId,
      format: "paste",
      filename: "Pasted text",
      originalBytes: encoder.encode(text),
      originalSha256: "d".repeat(64),
      extractedText: text,
      passages: [
        {
          id: fakePassageId,
          sourceId: fakeSourceId,
          range: { start: 0, end: firstLength },
          location: { start: 0, end: firstLength, line: 1, column: 1 },
          text: first,
        },
        {
          id: fakeSecondPassageId,
          sourceId: fakeSourceId,
          range: { start: lastStart, end: lastStart + lastPad },
          location: { start: lastStart, end: lastStart + lastPad, line: 3, column: 1 },
          text: last,
        },
      ],
    };
    const section = passagesSection(read, meetingId, { page: 1, layout });
    const html = renderPage(section.title, section.body, layout).html;
    return { bytes: Buffer.byteLength(html, "utf8"), finalPage: section.finalPage };
  };

  /**
   * The largest ASCII padding for which the predicate still keeps the document
   * on one page, found by a bounded search over a monotone predicate. Nothing
   * here assumes the size the allowance has: the search measures the served
   * page, so a planner whose allowance changed simply produces a different
   * document, and the byte assertion in the test reports it.
   */
  const largestPad = (pad: (value: number) => boolean): number => {
    let low = 0;
    let high = CONTENT_BYTE_LIMIT + 100_000;
    assert.equal(pad(high), false, "the upper search bound does not fit one page");
    assert.equal(pad(0), true, "the unpadded rows fit one page");
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      if (pad(middle)) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  // Each passage fits one page on its own: pad the second one first, then take
  // up whatever slack remains on the first, so both rows stay whole.
  const lastPad = largestPad((value) => measure(0, value).finalPage === 1);
  const firstPad = largestPad((value) => measure(value, lastPad).finalPage === 1);
  const state = measure(firstPad, lastPad);
  assert.equal(state.finalPage, 1, "the calibrated document is a single page");
  const fitText = `${FITTING_FIRST_PASSAGE}${"x".repeat(firstPad)}\n\n${"A".repeat(lastPad)}`;
  return { fitText, overflowText: `${fitText}A`, expectedBytes: state.bytes };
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

/** The quotation rows a passages document renders, read from its own markers. */
function renderedRows(document: string): RenderedRow[] {
  return readTranscript(document).rows().map((row) => ({
    anchor: row.anchor,
    text: row.quote,
    passageId: row.passageId,
    citationStart: rangeStart(row.citation),
    citationEnd: rangeEnd(row.citation),
    displayStart: rangeStart(row.displayedRange),
    displayEnd: rangeEnd(row.displayedRange),
    position: row.position,
    location: row.location,
    continuation: row.continuation,
    link: row.bookmark,
  }));
}

/** The first offset a displayed range sentence names (`... range 3–9 ...`). */
function rangeStart(text: string): number {
  const match = /(\d+)–(\d+)/.exec(text);
  assert.notEqual(match, null, `the range sentence ${text} names its bounds`);
  return Number(match![1]);
}

/** The second offset a displayed range sentence names. */
function rangeEnd(text: string): number {
  const match = /(\d+)–(\d+)/.exec(text);
  assert.notEqual(match, null, `the range sentence ${text} names its bounds`);
  return Number(match![2]);
}

/** The href of a rendered pager link, or null when that direction is absent. */
function pagerHref(document: string, rel: "prev" | "next"): string | null {
  const pager = readTranscript(document).pager();
  if (pager === undefined) return null;
  const link = rel === "prev" ? pager.previous : pager.next;
  return link === undefined ? null : link.href;
}

interface PagerRange {
  readonly first: number;
  readonly last: number;
  readonly total: number;
}

/** The visible row range a paged document names beside its pager links. */
function pagerRange(document: string): PagerRange | null {
  const range = readTranscript(document).rowRange();
  const match = /Rows (\d+)–(\d+) of (\d+)/.exec(range);
  return match === null
    ? null
    : { first: Number(match[1]), last: Number(match[2]), total: Number(match[3]) };
}

/** The first ordinal a rendered passage list numbers from. */
function listStart(document: string): number {
  return readTranscript(document).listStart();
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

interface TimedReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bytes: Buffer;
  readonly body: string;
  readonly elapsed: number;
}

/**
 * Measure one GET from before the request until its final response byte. The
 * elapsed time is recorded in the response-end callback before the received
 * chunks are concatenated or decoded, so client-side copying cannot turn a
 * request that finished within the limit into a failing measurement.
 */
async function timedGet(origin: string, path: string): Promise<TimedReply> {
  const url = new URL(origin);
  assert.ok(path.startsWith("/") || path.startsWith(`${url.origin}/`), `the request target ${path} is root-relative`);
  const resolved = new URL(path, url.origin);
  assert.equal(resolved.origin, url.origin, `the request target ${path} names the application's own origin`);
  const target = `${resolved.pathname}${resolved.search}`;
  const started = performance.now();
  return new Promise<TimedReply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method: "GET",
        path: target,
        headers: { host: url.host, "content-length": 0 },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const elapsed = performance.now() - started;
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bytes,
            body: bytes.toString("utf8"),
            elapsed,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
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
// A child whose original reads fail with EACCES
// ---------------------------------------------------------------------------

interface FaultServer {
  readonly directory: string;
  readonly origin: string;
  cleanup(): Promise<void>;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FAULT_CHILD_ENTRY = join(HERE, "passages-fault-child.ts");

/**
 * Seed a caller-owned directory, then start the real application child whose
 * original-file adapter refuses the hashes the seed designates with EACCES.
 * The designated originals stay present as regular files.
 */
async function startFaultServer(
  seed: (directory: string) => Promise<readonly string[]>,
): Promise<FaultServer> {
  const directory = mkdtempSync(join(tmpdir(), "passages-fault-"));
  let child: ChildServer | null = null;
  try {
    const denied = await seed(directory);
    child = await startChildServer({
      directory,
      entry: FAULT_CHILD_ENTRY,
      args: denied.flatMap((hash) => ["--deny-original", hash]),
    });
    const origin = await child.waitReady();
    return {
      directory,
      origin,
      async cleanup() {
        try {
          await child?.cleanup();
          rmSync(directory, { recursive: true, force: true });
        } catch (error) {
          throw new Error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    };
  } catch (error) {
    try {
      await child?.cleanup();
      rmSync(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new Error(
        `the fault child start failed (${error instanceof Error ? error.message : String(error)}); cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The shared child with a small, many-passage and two-MiB source
// ---------------------------------------------------------------------------

interface MainSeed {
  readonly small: SeededSource;
  readonly many: SeededSource;
  readonly long: SeededSource;
  readonly fit: SeededSource;
  readonly overflow: SeededSource;
  readonly twentyOne: SeededSource;
  /** The exact byte count the calibration predicts for the fit document. */
  readonly fitExpectedBytes: number;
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
      // The fit and overflow meetings are created consecutively, so their ids
      // have the same length and the two calibrated texts differ by one byte
      // only.
      const fitMeeting = await createMeeting(store, parents, "Exactly fitting source", "2026-03-04");
      const overflowMeeting = await createMeeting(store, parents, "Just over the fitting size", "2026-03-05");
      const twentyOneMeeting = await createMeeting(store, parents, "Twenty-one short passages", "2026-03-06");
      const small = await pasteSource(
        store,
        engagement.id,
        smallMeeting,
        'Small source: Alice said "Hello" & <goodbye>.',
      );
      const many = await pasteSource(store, engagement.id, manyMeeting, manyText());
      const long = await pasteSource(store, engagement.id, longMeeting, longText());
      const fixture = fittingFixture(store, fitMeeting);
      const fit = await pasteSource(store, engagement.id, fitMeeting, fixture.fitText);
      const overflow = await pasteSource(store, engagement.id, overflowMeeting, fixture.overflowText);
      const twentyOne = await pasteSource(store, engagement.id, twentyOneMeeting, twentyOneText());
      main = { small, many, long, fit, overflow, twentyOne, fitExpectedBytes: fixture.expectedBytes };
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
  it("fixtures: the many-passage and single-passage sources are each exactly 2 MiB with their intended shapes", () => {
    assert.equal(Buffer.byteLength(main.small.text, "utf8") > PAGE_BYTE_LIMIT, false, "the small source fits one page");
    assert.equal(Buffer.byteLength(main.many.text, "utf8"), CONTENT_BYTE_LIMIT, "the many-passage source is exactly 2 MiB");
    assert.equal(Buffer.byteLength(main.long.text, "utf8"), CONTENT_BYTE_LIMIT, "the single-passage source is exactly 2 MiB");
    assert.equal(main.many.passages.length, MANY_PASSAGE_COUNT, "the many-passage source keeps its 405 stored passages");
    assert.equal(main.long.passages.length, 1, "the long source is one stored passage");
    assert.equal(main.fit.passages.length, 2, "the exactly fitting source is two stored passages");
    assert.equal(main.overflow.passages.length, 2, "the paired overflow source is two stored passages");
    assert.equal(main.twentyOne.passages.length, 21, "the short source keeps its 21 stored passages");
    assert.equal(
      main.overflow.text.length,
      main.fit.text.length + 1,
      "the paired overflow text is the fitting text plus one ASCII byte",
    );
    assert.equal(
      main.overflow.text.slice(0, main.fit.text.length),
      main.fit.text,
      "the paired overflow text starts with the whole fitting text",
    );
    assert.equal(Buffer.byteLength(main.fit.text, "utf8") > 0, true);
  });

  it("row 1: a verified source that fits one page shows its source and ordered quotations with no paging links", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.small.meetingId);
    const page = await passagesPage(base, row.passages);
    assert.equal(page.rows.length, main.small.passages.length, "every stored passage is shown once");
    assert.deepEqual(page.rows.map((candidate) => candidate.text), main.small.passages.map((p) => p.text));
    assert.equal(page.rows[0].citationStart, main.small.passages[0].range.start);
    assert.equal(page.rows[0].citationEnd, main.small.passages[0].range.end);
    const source = readTranscript(page.document).source();
    assert.equal(source.filename, row.filename, "the source filename is shown");
    assert.equal(source.format, main.small.format, "the stored format is shown");
    assert.equal(page.previous, null, "page one has no Previous link");
    assert.equal(page.next, null, "a one-page source has no Next link");
    assert.equal(readTranscript(page.document).pager(), undefined, "no paging navigation at all");
  });

  it("row 1 (exactly fitting): a source whose complete page is exactly the byte limit stays on one unlinked page", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.fit.meetingId);
    const page = await passagesPage(base, row.passages);
    assert.equal(page.bytes, PAGE_BYTE_LIMIT, "the complete document is exactly 262,144 UTF-8 bytes");
    assert.equal(page.bytes, main.fitExpectedBytes, "the served document is the size the calibration measured");
    assert.equal(page.rows.length, main.fit.passages.length, "every stored passage is shown once");
    assert.deepEqual(page.rows.map((candidate) => candidate.text), main.fit.passages.map((passage) => passage.text));
    assert.equal(page.previous, null, "the exactly fitting source has no Previous link");
    assert.equal(page.next, null, "the exactly fitting source has no Next link");
    assert.equal(readTranscript(page.document).pager(), undefined, "no paging navigation at all");
  });

  it("row 1 (one byte over): the paired overflow source moves its last row intact onto a second page", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.overflow.meetingId);
    const first = await passagesPage(base, row.passages);
    // One added ASCII byte takes the source over the limit, so it pages; page
    // one keeps its first row alone and every served document stays within the
    // limit.
    assert.ok(first.bytes <= PAGE_BYTE_LIMIT, `page one is ${first.bytes} bytes, at most ${PAGE_BYTE_LIMIT}`);
    assert.equal(first.previous, null, "page one has no Previous link");
    assert.notEqual(first.next, null, "the overflow source offers a Next link");
    const last = await passagesPage(base, first.next!);
    assert.ok(last.bytes <= PAGE_BYTE_LIMIT, `page two is ${last.bytes} bytes, at most ${PAGE_BYTE_LIMIT}`);
    assert.equal(last.previous, row.passages, "Previous returns to the base URL");
    assert.equal(last.next, null, "the last page has no Next link");
    // The whole last passage moved intact: same stored passage, same citation
    // range, and the complete padded quotation with the one added byte.
    const stored = main.overflow.passages[1];
    const movedRow = last.rows[0];
    assert.equal(movedRow.passageId, stored.id, "the moved row keeps the stored passage identity");
    assert.equal(movedRow.citationStart, stored.range.start, "the moved row keeps the stored citation start");
    assert.equal(movedRow.citationEnd, stored.range.end, "the moved row keeps the stored citation end");
    assert.equal(movedRow.continuation, "", "the moved row is the whole passage, not a continuation");
    assert.equal(movedRow.text, stored.text, "the moved row holds the complete quotation intact");
    assert.equal(movedRow.text.length, main.fit.passages[1].text.length + 1, "the moved quotation carries the added byte");
    assert.deepEqual(first.rows.map((candidate) => candidate.text), [main.overflow.passages[0].text], "page one keeps the first row");
  });

  it("row 2 (21 short passages): page one presents 20 rows and Next, and page two the last passage and Previous to the base URL", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.twentyOne.meetingId);
    const first = await passagesPage(base, row.passages);
    // Both served documents stay within the complete response limit.
    assert.ok(first.bytes <= PAGE_BYTE_LIMIT, `page one is ${first.bytes} bytes, at most ${PAGE_BYTE_LIMIT}`);
    assert.equal(first.path, row.passages, "page one is served at the base URL");
    assert.equal(first.rows.length, PAGE_ROW_LIMIT, "page one presents 20 rows");
    assert.deepEqual(
      first.rows.map((candidate) => candidate.text),
      main.twentyOne.passages.slice(0, PAGE_ROW_LIMIT).map((passage) => passage.text),
      "page one shows the first twenty passages in stored order",
    );
    assert.equal(first.previous, null, "page one has no Previous link");
    assert.equal(first.next, `${row.passages}/page/2`, "Next names the second page canonically");
    const last = await passagesPage(base, first.next!);
    assert.ok(last.bytes <= PAGE_BYTE_LIMIT, `page two is ${last.bytes} bytes, at most ${PAGE_BYTE_LIMIT}`);
    assert.equal(last.rows.length, 1, "page two presents the last passage alone");
    assert.equal(last.rows[0].text, main.twentyOne.passages[20].text, "page two shows the stored last passage");
    assert.equal(last.previous, row.passages, "Previous returns to the base URL");
    assert.equal(last.next, null, "the last page has no Next link");
    assert.deepEqual(
      pagerRange(last.document),
      { first: 21, last: 21, total: 21 },
      "page two names its own visible row range",
    );
  });

  it("row 2: a multi-page source serves page one at the base URL and /page/1 with a Next link to page two", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const fromBase = await passagesPage(base, row.passages);
    assert.equal(fromBase.rows.length, PAGE_ROW_LIMIT, "page one holds its bounded row count");
    assert.equal(fromBase.previous, null);
    assert.equal(fromBase.next, `${row.passages}/page/2`, "Next names the second page canonically");
    assert.deepEqual(
      pagerRange(fromBase.document),
      { first: 1, last: PAGE_ROW_LIMIT, total: main.many.passages.length },
      "page one names its visible row range and the whole source",
    );
    assert.equal(listStart(fromBase.document), 1, "page one starts its ordered list at row one");
    const fromOne = await passagesPage(base, `${row.passages}/page/1`);
    assert.deepEqual(fromOne.rows.map((candidate) => candidate.text), fromBase.rows.map((candidate) => candidate.text));
    assert.deepEqual(pagerRange(fromOne.document), pagerRange(fromBase.document), "the base and /page/1 show the same range");
    assert.equal(fromOne.next, fromBase.next, "the base and /page/1 render the same page-one navigation");
  });

  it("row 3: following Next and Previous opens adjacent ranges without missing or repeated quotation text", async () => {
    const base = origin();
    const row = await onlySourceRow(base, main.many.meetingId);
    const before = workspaceSnapshot(mainServer!.directory);
    const pages = await followAllPages(base, row.passages);
    const expectedPageCount = Math.ceil(main.many.passages.length / PAGE_ROW_LIMIT);
    assert.equal(pages.length, expectedPageCount, "the source spans the expected number of bounded pages");
    assert.ok(
      pages.slice(0, -1).every((page) => page.rows.length === PAGE_ROW_LIMIT),
      "every page but the final one holds its bounded row count",
    );
    assert.equal(
      pages[pages.length - 1].rows.length,
      main.many.passages.length % PAGE_ROW_LIMIT || PAGE_ROW_LIMIT,
      "the final page holds the remaining rows",
    );
    let ordinal = 1;
    for (const [index, page] of pages.entries()) {
      if (index > 0) {
        assert.equal(page.previous, pages[index - 1].path, "Previous opens the adjacent earlier range");
      }
      if (index < pages.length - 1) {
        assert.equal(page.next, pages[index + 1].path, "Next opens the adjacent later range");
      }
      assert.deepEqual(
        pagerRange(page.document),
        { first: ordinal, last: ordinal + page.rows.length - 1, total: main.many.passages.length },
        "each page names its own visible row range",
      );
      assert.equal(listStart(page.document), ordinal, "each page continues the ordered list at its first row");
      ordinal += page.rows.length;
    }
    assert.equal(ordinal, main.many.passages.length + 1, "the pages cover every stored row exactly once");
    assert.equal(pages[1].previous, row.passages, "the second page's Previous link uses the page-one base URL");
    assert.equal(pages[1].next, `${row.passages}/page/3`);
    assert.equal(pages[pages.length - 1].next, null, "the final page has no Next link");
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
    const previousRowCount = pages.slice(0, -1).reduce((total, page) => total + page.rows.length, 0);
    assert.equal(final.next, null, "there is no Next link after the final page");
    assert.equal(final.previous, pages[pages.length - 2].path, "the final page links back to the adjacent page");
    assert.deepEqual(
      final.rows.map((candidate) => candidate.text),
      main.many.passages.slice(previousRowCount).map((passage) => passage.text),
      "the final page holds exactly the remaining stored quotations",
    );
    assert.deepEqual(
      pagerRange(final.document),
      {
        first: previousRowCount + 1,
        last: main.many.passages.length,
        total: main.many.passages.length,
      },
      "the final page names the remaining visible range",
    );
    assert.equal(listStart(final.document), previousRowCount + 1, "the final list continues from the first remaining row");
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
    // The one stored passage spans several pages of displayed rows, so a
    // continuation page names visible row ordinals, not passage ordinals.
    assert.ok(pages.length > 1, "the long passage continues on a later page");
    const continuationPage = pages[1];
    const firstOnContinuation = pages[0].rows.length + 1;
    const expectedRange = {
      first: firstOnContinuation,
      last: firstOnContinuation + continuationPage.rows.length - 1,
      total: rows.length,
    };
    assert.deepEqual(
      pagerRange(continuationPage.document),
      expectedRange,
      "the continuation page names its visible row range",
    );
    assert.ok(
      continuationPage.document.includes(
        `Rows ${expectedRange.first}–${expectedRange.last} of ${expectedRange.total}`,
      ),
      "the continuation page labels those ordinals as rows",
    );
  });

  it("row 6: the 2 MiB source serves first, middle and final pages within size, row and timing limits", async (t) => {
    const base = origin();
    const row = await onlySourceRow(base, main.long.meetingId);
    const pages = await followAllPages(base, row.passages);
    const stored = main.long.passages[0];
    // The traversal itself must cover the complete stored quotation in order,
    // with contiguous displayed ranges, before any timed reply is trusted.
    const traversedRows = pages.flatMap((page) => page.rows);
    assert.ok(pages.length > 1, "the 2 MiB source spans more than one page");
    assert.ok(traversedRows.length > 0, "the traversal shows quotations");
    assert.equal(traversedRows.map((candidate) => candidate.text).join(""), stored.text, "the traversal covers the whole quotation");
    let cursor = stored.range.start;
    for (const candidate of traversedRows) {
      assert.equal(candidate.passageId, stored.id, "every traversed row names its stored passage");
      assert.equal(candidate.citationStart, stored.range.start, "every traversed row keeps the citation range");
      assert.equal(candidate.citationEnd, stored.range.end);
      assert.equal(candidate.displayStart, cursor, "the traversed displayed ranges are contiguous");
      assert.ok(candidate.displayEnd > candidate.displayStart);
      assert.equal(
        candidate.text,
        stored.text.slice(candidate.displayStart - stored.range.start, candidate.displayEnd - stored.range.start),
        "every traversed row quotes its exact displayed range",
      );
      cursor = candidate.displayEnd;
    }
    assert.equal(cursor, stored.range.end, "the traversed rows cover the whole citation range");

    const middleIndex = Math.floor((pages.length - 1) / 2);
    assert.ok(middleIndex > 0 && middleIndex < pages.length - 1, "the middle page is distinct from the ends");
    const selected = [
      { label: "first", page: pages[0] },
      { label: "middle", page: pages[middleIndex] },
      { label: "final", page: pages[pages.length - 1] },
    ];
    const timed: Array<{ readonly label: string; readonly page: RenderedPage; readonly reply: TimedReply }> = [];
    for (const { label, page } of selected) {
      timed.push({ label, page, reply: await timedGet(base, page.path) });
    }
    // Report every measurement before applying any individual timing verdict.
    for (const { label, reply } of timed) {
      t.diagnostic(
        `${label} page GET ${reply.elapsed.toFixed(1)} ms; under ${TARGET_MS} ms: ${reply.elapsed < TARGET_MS ? "yes" : "no"}; ` +
          `passes ${TIMING_LIMIT_MS} ms: ${reply.elapsed <= TIMING_LIMIT_MS ? "yes" : "no"}`,
      );
    }
    // Size and content are hard assertions at every latency: validate all three
    // timed replies before a slow request can short-circuit the checks.
    for (const { label, page, reply } of timed) {
      assert.equal(reply.status, 200, `${label} page is served`);
      const rows = renderedRows(reply.body);
      assert.ok(rows.length > 0, `${label} page shows its quotations`);
      assert.ok(rows.length <= PAGE_ROW_LIMIT, `${label} page has ${rows.length} rows`);
      assert.ok(reply.bytes.byteLength <= PAGE_BYTE_LIMIT, `${label} page is ${reply.bytes.byteLength} bytes`);
      assert.deepEqual(rows, page.rows, `${label} timed reply matches the traversed page's complete row list`);
    }
    for (const { label, reply } of timed) {
      assert.ok(reply.elapsed <= TIMING_LIMIT_MS, `${label} page GET took ${reply.elapsed.toFixed(1)} ms`);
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
    const onPagePassage = main.many.passages[0];
    const offPagePassage = main.many.passages[PAGE_ROW_LIMIT];
    const onPageBookmark = `${row.passages}#${encodeURIComponent(
      legacyAnchor(main.many.sourceId, onPagePassage.id),
    )}`;
    const onPage = splitLink(base, row.passages, onPageBookmark);
    assert.equal(onPage.path, row.passages, "the legacy bookmark opens the base passages URL");
    const one = await passagesPage(base, onPage.path);
    const onPageAnchor = decodeURIComponent(onPage.fragment);
    const onPageTargets = one.rows.filter((candidate) => candidate.anchor === onPageAnchor);
    assert.equal(onPageTargets.length, 1, "an on-page passage keeps its legacy fragment target");
    assert.equal(onPageTargets[0].text, onPagePassage.text, "the legacy target shows its stored quotation");
    assert.ok(one.document.includes(`id="${onPageAnchor}"`), "the on-page row carries the legacy id");

    const offPageBookmark = `${row.passages}#${encodeURIComponent(
      legacyAnchor(main.many.sourceId, offPagePassage.id),
    )}`;
    const offPage = splitLink(base, row.passages, offPageBookmark);
    assert.equal(offPage.path, row.passages, "the off-page legacy bookmark also opens the base passages URL");
    const offPageAnchor = decodeURIComponent(offPage.fragment);
    let page = await passagesPage(base, offPage.path);
    assert.equal(
      page.rows.some((candidate) => candidate.anchor === offPageAnchor),
      false,
      "the off-page passage is not rendered on page one",
    );
    let followed = 0;
    while (!page.rows.some((candidate) => candidate.anchor === offPageAnchor)) {
      assert.notEqual(page.next, null, "the off-page passage remains reachable through Next");
      page = await passagesPage(base, page.next!);
      followed += 1;
      assert.ok(followed <= 100, "the legacy target is reached within the bounded pages");
    }
    assert.ok(followed > 0, "the off-page legacy target required following Next");
    const offPageTargets = page.rows.filter((candidate) => candidate.anchor === offPageAnchor);
    assert.equal(offPageTargets.length, 1, "the legacy fragment identifies exactly one later row");
    assert.equal(offPageTargets[0].text, offPagePassage.text, "the later legacy target shows its stored quotation");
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
    let server: FaultServer | null = null;
    let firstMeeting = "";
    let foreignMeeting = "";
    let firstQuote = "";
    let foreignQuote = "";
    let foreignHash = "";
    try {
      server = await startFaultServer(async (directory) => {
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
          return [foreignHash];
        } finally {
          await store.close();
        }
      });
      const base = server.origin;
      assert.notEqual(base, null);
      const firstRow = await onlySourceRow(base!, firstMeeting);
      const foreignRow = await onlySourceRow(base!, foreignMeeting);
      // The foreign original is left in place as a regular file whose read the
      // child refuses with EACCES, so a mistaken cross-meeting read would fail
      // on its own file access rather than on a missing path.
      const foreignOriginal = join(server.directory, "originals", foreignHash);
      assert.equal(existsSync(foreignOriginal), true, "the unreadable foreign original still exists");
      assert.equal(statSync(foreignOriginal).isFile(), true, "the foreign original is a regular file");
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
      readonly label: string;
      readonly meetingId: string;
      readonly filename: string;
      readonly text: string;
      readonly hash: string;
      readonly length: number;
    }
    let server: FaultServer | null = null;
    const cases: BrokenCase[] = [];
    try {
      server = await startFaultServer(async (directory) => {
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
            cases.push({ label, meetingId, filename: source.filename, text, hash, length });
          }
          const denied = cases.find((candidate) => candidate.label === "unreadable")?.hash;
          assert.notEqual(denied, undefined, "the unreadable case has an original hash");
          return [denied!];
        } finally {
          await store.close();
        }
      });
      const base = server.origin;
      assert.notEqual(base, null);
      const originals = join(server.directory, "originals");
      const [missing, unreadable, wrongLength, failingHash] = cases;
      rmSync(join(originals, missing.hash));
      const unreadableOriginal = join(originals, unreadable.hash);
      assert.equal(existsSync(unreadableOriginal), true, "the unreadable original still exists");
      assert.equal(statSync(unreadableOriginal).isFile(), true, "the unreadable original is a regular file");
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
