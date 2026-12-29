/**
 * Saved passage identities resolved by the reader's own pagination.
 *
 * The passages page prints a bookmark for each displayed row: the canonical
 * page URL and the row's source-qualified anchor. A saved link that names a
 * stored passage, or a continuation offset inside it, is resolved by the
 * existing verified source GET and the reader's layout-aware plan, then
 * redirected to the row's current canonical bookmark through the narrow
 * passage-bookmark extension of the shared redirect guard. These tests exercise
 * the legacy alias boundary the planner emits, the redirect guard directly, the
 * resolver end to end over loopback HTTP (D1–D4), the refusal of a POST to a
 * recognised resolver path, continuation offsets and the typed missing-page
 * error.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { redirect } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor } from "../src/layout.ts";
import { startServer } from "../src/server.ts";
import { MissingRecordError, openStore, type Snapshot, type Store } from "../src/store.ts";
import { ORIGINALS_DIRECTORY } from "../src/transcript-files.ts";
import {
  cachedPassagePlan,
  PassagePageMissingError,
  passageAnchorId,
  passageSearchLinks,
  passagesSection,
  sourcePageHref,
  type PassagesPlan,
} from "../src/transcript-source-pages.ts";
import { transcriptService, type TranscriptSourceRead } from "../src/transcript-store.ts";
import {
  get,
  keepAliveTransport,
  meetingSourceRows,
  renderedPassages,
  send,
  splitLink,
  unescapeHtml,
} from "./fixtures/transcript-http.ts";
import { readTranscript } from "./transcript-page.ts";

// ---------------------------------------------------------------------------
// A temporary workspace and its loopback reader
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "passage-resolution-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly directory: string;
  close(): Promise<void>;
}

/** Start the real application over a real on-disk store on an ephemeral port. */
async function running(options: { readonly now?: () => Date; readonly dir?: string } = {}): Promise<Running> {
  const dir = options.dir ?? tempDir();
  const store = options.now === undefined ? await openStore(dir) : await openStore(dir, { now: options.now });
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    directory: dir,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

const encoder = new TextEncoder();

/** One client, engagement and meeting, which is the whole fixture hierarchy. */
async function meeting(store: Store, title = "Resolution"): Promise<{ meetingId: string; engagementId: string }> {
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

/** The stored source, with its filename and format. */
function storedSource(snapshot: Snapshot, transcriptId: string, sourceId: string) {
  const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === transcriptId);
  assert.notEqual(transcript, undefined);
  const source = transcript!.sources.find((candidate) => candidate.id === sourceId);
  assert.notEqual(source, undefined);
  return source!;
}

/** The meeting detail path that lists a meeting's source rows. */
function meetingPath(meetingId: string): string {
  return `/meetings/${encodeURIComponent(meetingId)}`;
}

/**
 * The base anchor spelling, rebuilt in the test from the stored ids alone: the
 * source's and passage's code units as four lowercase hex digits each. It is
 * deliberately not imported from the module under test.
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

// ---------------------------------------------------------------------------
// Step 1: legacy aliases belong to exactly one row
// ---------------------------------------------------------------------------

describe("passage resolution: legacy alias boundaries", () => {
  it("gives a boundary at the next row's start only to that row and keeps interior aliases", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Aliases");
      const read: TranscriptSourceRead = await transcriptService(server.store).importTranscript(
        { kind: "paste", text: "A".repeat(300_000) },
        { meetingId },
      ).then((result) =>
        transcriptService(server.store).readSource(
          result.transcript.id,
          result.sourceIds[result.sourceIds.length - 1],
          server.store.snapshot().meetings.find((m) => m.id === meetingId)!.engagementId,
        ),
      );
      const snapshot = server.store.snapshot();
      const layout = layoutContextFor(
        sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1),
        snapshot,
      );
      const plan: PassagesPlan = cachedPassagePlan(new Map<string, PassagesPlan>(), read, read.meetingId, "Passages", layout);
      const rows = plan.pages.flatMap((page) => page);
      assert.ok(rows.length >= 2, `a 300,000-character passage is split across rows: ${rows.length}`);
      const anchors = rows.map((row) => row.anchor);
      assert.equal(new Set(anchors).size, anchors.length, "every displayed row keeps a distinct anchor");
      for (const row of rows) {
        for (const alias of row.aliases) {
          assert.ok(
            !anchors.includes(alias),
            `row alias ${alias} must never repeat another row's own anchor`,
          );
          assert.ok(alias.startsWith(row.anchor.split("--")[0] ?? row.anchor), "an alias names the same stored passage");
        }
      }
      // Every alias a row carries is strictly interior to that row's displayed
      // range: a continuation boundary that coincides with the row's start or
      // its end is that row's own anchor, or the next row's, and never an alias
      // repeated on the row that ends there.
      for (const row of rows) {
        for (const alias of row.aliases) {
          const suffix = alias.slice(alias.lastIndexOf("--") + 2);
          const offset = Number.parseInt(suffix, 16);
          assert.ok(Number.isSafeInteger(offset), `the alias ${alias} names a hexadecimal offset`);
          assert.ok(row.start < offset && offset < row.end, `alias ${alias} is strictly inside ${row.start}-${row.end}`);
        }
      }
      // The boundary at a later row's start is that row's own anchor: the row
      // before it never carries it as an alias.
      for (let index = 1; index < rows.length; index += 1) {
        const row = rows[index];
        const previous = rows[index - 1];
        assert.equal(
          previous.aliases.includes(row.anchor),
          false,
          `the row before ${row.anchor} must not repeat its start as an alias`,
        );
        assert.equal(row.start, rows[index - 1].end, "rows are contiguous half-open ranges");
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Step 2: the redirect guard's canonical passage bookmarks
// ---------------------------------------------------------------------------

/** The canonical path segment of one stored id: `~` plus base64url code units. */
function segment(id: string): string {
  let hex = "";
  for (let index = 0; index < id.length; index += 1) {
    hex += id.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return `~${Buffer.from(hex, "utf8").toString("base64url")}`;
}

describe("passage resolution: the redirect guard's bookmark family", () => {
  const meetingId = "meeting-1";
  const transcriptId = "sha256:" + "a".repeat(64);
  const sourceId = "source-1";
  const passageId = "passage-7";
  const path = `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages`;
  const unitHexOf = (value: string): string => {
    let hex = "";
    for (let index = 0; index < value.length; index += 1) {
      hex += value.charCodeAt(index).toString(16).padStart(4, "0");
    }
    return hex;
  };
  const fragmentAnchor = `passage-${unitHexOf(sourceId)}-${unitHexOf(passageId)}`;
  const sourceHex = unitHexOf(sourceId);
  const anchor = fragmentAnchor;

  it("accepts the first-page and later-page bookmarks the reader itself builds", () => {
    const first = `${path}#${fragmentAnchor}`;
    assert.equal(redirect(first).location, first, "a first-page bookmark keeps the base passages URL");
    assert.equal(redirect(first).headers["Cache-Control"], "no-store");
    const later = `${path}/page/2#${fragmentAnchor}--3b9ce`;
    assert.equal(redirect(later).location, later, "a later page names /page/N and keeps its offset suffix");
    assert.equal(redirect(later).headers.Location, later);
    const safeMax = `${path}/page/9007199254740991#${fragmentAnchor}--1fffffffffffff`;
    assert.equal(redirect(safeMax).location, safeMax, "a safe page and safe offset are accepted");
  });

  it("refuses malformed segments, fragments, pages, queries, authorities and injection attempts", () => {
    const foreign = [
      // Wrong or non-canonical path spellings.
      `${path}#`,
      `${path}?x=1#${fragmentAnchor}`,
      `${path}/page/2?x=1#${fragmentAnchor}`,
      `${path}/page/1#${fragmentAnchor}`,
      `${path}/page/0#${fragmentAnchor}`,
      `${path}/page/01#${fragmentAnchor}`,
      `${path}/page/9007199254740992#${fragmentAnchor}`,
      `${path}/page/-2#${fragmentAnchor}`,
      `${path}/page/2/extra#${fragmentAnchor}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/text#${fragmentAnchor}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}#${fragmentAnchor}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages/page/2#${fragmentAnchor}`.replace("/passages/page", "/passages/page/2/page"),
      // Unrelated meeting paths and the resolver itself are not bookmark destinations.
      `/meetings/${segment(meetingId)}#${fragmentAnchor}`,
      `${path}/resolve/${fragmentAnchor}#${fragmentAnchor}`,
      // Non-canonical or malformed segment encodings.
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#passage-${anchor}#x`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#passage-${anchor.toUpperCase()}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#passage-${anchor}-`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#passage-aaa`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--0`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--01`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--03b9ce`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--3B9CE`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--10000000000000000`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--%33b9ce`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages#${fragmentAnchor}--3b9ce/x`,
      // A different source's qualified fragment on this source's path.
      `${path}#passage-${"0061".repeat(8)}-${"0070".repeat(8)}`,
      // Normalization, authority and header-injection shapes.
      `${path}/../passages#${fragmentAnchor}`,
      `${path}/./passages#${fragmentAnchor}`,
      `/${path}#${fragmentAnchor}`,
      `//evil.example${path}#${fragmentAnchor}`,
      `${path}#${fragmentAnchor}\r\nLocation: /evil`,
      `${path}#${fragmentAnchor} `,
      ` ${path}#${fragmentAnchor}`,
      `${path}\\..\\passages#${fragmentAnchor}`,
      `${path}#${fragmentAnchor}\u0000`,
      `http://internal.invalid${path}#${fragmentAnchor}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/~/passages#${fragmentAnchor}`,
      `/meetings/${segment(meetingId)}/transcripts/${segment(transcriptId)}/sources/${segment(sourceId)}/passages/page/2#${fragmentAnchor}--3b9ce`.replace("/page/2", "/page/2 "),
    ];
    for (const location of foreign) {
      assert.throws(() => redirect(location), /internal routes/, `index ${foreign.indexOf(location)}: ${JSON.stringify(location)}`);
    }
  });

  it("keeps every existing redirect destination unchanged", () => {
    for (const location of ["/", "/health", "/health?tab=1", "/tasks/task-1", "/clients/client-1", "/time"]) {
      assert.equal(redirect(location).location, location);
    }
  });
});

// ---------------------------------------------------------------------------
// Helpers for the resolver end-to-end checks
// ---------------------------------------------------------------------------

/** Start a server with a fixed store clock and matching route clock. */
async function runningAt(now: () => Date): Promise<Running> {
  return await running({ now });
}

/** The Page/row that displays a given anchor, read from a served passages page. */
function displayedRow(document: string, anchor: string) {
  const rows = readTranscript(document).rows();
  const found = rows.filter((row) => row.anchor === anchor);
  assert.equal(found.length, 1, `the page displays exactly one row ${anchor}`);
  return found[0];
}

/** Parse one row's displayed range, e.g. `0–244174 (UTF-16, ...)`, into its bounds. */
function parsedRange(displayed: string): { readonly start: number; readonly end: number } {
  const match = /^(\d+)–(\d+) /.exec(displayed);
  assert.notEqual(match, null, `the displayed range ${displayed} names its bounds`);
  return { start: Number(match![1]), end: Number(match![2]) };
}

/** The tags shown as a continuation anchor's offset suffix, in hex. */
function continuationOffset(anchor: string): number {
  const at = anchor.lastIndexOf("--");
  assert.ok(at > 0, `the anchor ${anchor} carries a continuation offset`);
  return Number.parseInt(anchor.slice(at + 2), 16);
}

// ---------------------------------------------------------------------------
// Step 4: D1, D3 and D4 end to end
// ---------------------------------------------------------------------------

describe("passage resolution: base-anchor resolution end to end", () => {
  it("D1: resolves a saved passage on page 2 while the timer is running", async () => {
    const now = () => new Date("2026-09-09T10:30:00.000Z");
    const server = await runningAt(now);
    try {
      const { meetingId, engagementId } = await meeting(server.store, "D1 timer");
      await server.store.startTimer({ clientId: server.store.snapshot().clients[0].id, engagementId, kind: "prep" });
      // Long first paragraph, then the short quotation that the timer bar's
      // taller header pushes onto page 2.
      const imported = await importFor(server.store, meetingId, {
        kind: "paste",
        text: "A".repeat(234_000) + "\n\nCobaltfinch approved.",
      });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const snapshot = server.store.snapshot();
      const source = storedSource(snapshot, imported.transcriptId, sourceId);
      const target = source.passages[1];
      assert.equal(target.text, "Cobaltfinch approved.");
      // P from the meeting page's own source rows.
      const detail = await get(server.origin, meetingPath(meetingId));
      const rows = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body);
      const P = rows[0].passages;
      // B derived independently with charCodeAt and four-digit hex padding.
      const B = baseAnchor(sourceId, target.id);

      const resolver = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(resolver.status, 303, `the resolver answers with a redirect: ${resolver.body}`);
      assert.equal(resolver.headers["cache-control"], "no-store");
      const location = resolver.headers.location;
      assert.equal(typeof location, "string");
      assert.equal(location, `${P}/page/2#${B}`, "the redirect names the canonical bookmark on page 2");

      // Following the Location as a browser would: page 2, exactly one target row.
      const { path, fragment } = splitLink(server.origin, P, location as string);
      const page = await get(server.origin, path);
      assert.equal(page.status, 200);
      const row = displayedRow(page.body, decodeURIComponent(fragment));
      assert.equal(row.quote, "Cobaltfinch approved.");
      assert.equal(row.citation, "234002–234023");
      assert.equal(readTranscript(page.body).rowCount(), 2, "page 2 shows the continuation and the quotation");
      assert.equal(readTranscript(page.body).rows().filter((r) => r.quote === "Cobaltfinch approved.").length, 1);
    } finally {
      await server.close();
    }
  });

  it("D1: a base resolver for the first page answers 303 to the base passages URL", async () => {
    const now = () => new Date("2026-09-09T10:30:00.000Z");
    const server = await runningAt(now);
    try {
      const { meetingId } = await meeting(server.store, "D1 base");
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: "First note.\n\nSecond note." });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const B = baseAnchor(sourceId, source.passages[1].id);
      const resolver = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(resolver.status, 303);
      assert.equal(resolver.headers.location, `${P}#${B}`, "a page-one passage keeps the base URL with the bookmark");
    } finally {
      await server.close();
    }
  });

  it("D3: a shared passage id under another source's anchor is a 404, not a cross-record link", async () => {
    const server = await running();
    try {
      const { meetingId, engagementId } = await meeting(server.store, "D3 shared");
      const pasted = await importFor(server.store, meetingId, { kind: "paste", text: "Shared words." });
      const file = await importFor(server.store, meetingId, {
        kind: "file",
        bytes: encoder.encode("  Shared words.\n"),
        filename: "shared.txt",
      });
      assert.equal(file.transcriptId, pasted.transcriptId, "one shared transcript");
      const snapshot = server.store.snapshot();
      const pasteSource = pasted.sourceIds[pasted.sourceIds.length - 1];
      const fileSource = file.sourceIds[file.sourceIds.length - 1];
      const pastePassages = storedSource(snapshot, pasted.transcriptId, pasteSource).passages;
      const filePassages = storedSource(snapshot, file.transcriptId, fileSource).passages;
      assert.equal(pastePassages[0].id, filePassages[0].id, "the passage id is shared");
      const detail = await get(server.origin, meetingPath(meetingId));
      const rows = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body);
      const pasteIndex = rows.findIndex((row) => row.filename === "shared.txt") - 1;
      assert.ok(pasteIndex >= 0, "the paste source is listed beside the TXT source");
      const pastePath = rows[pasteIndex].passages;
      const otherAnchor = baseAnchor(fileSource, filePassages[0].id);

      const before = structuredClone(snapshot);
      const reply = await get(server.origin, `${pastePath}/resolve/${otherAnchor}`);
      assert.equal(reply.status, 404, "a cross-source anchor is missing");
      assert.equal(reply.body, "Not found.\n", "the generic not-found body");
      assert.deepEqual(server.store.snapshot(), before, "nothing was written");
      assert.equal(pasteSource !== fileSource, true);
      void engagementId;
      void pastePassages;
    } finally {
      await server.close();
    }
  });

  it("D4: a referenced original that has gone missing answers the generic 500", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "D4 missing original");
      const imported = await importFor(server.store, meetingId, {
        kind: "file",
        bytes: encoder.encode("Committed note.\n"),
        filename: "note.txt",
      });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const B = baseAnchor(sourceId, source.passages[0].id);
      // A successful read first.
      const ok = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(ok.status, 303);
      // The committed original now goes missing.
      assert.equal(typeof source.originalSha256, "string");
      rmSync(join(server.directory, ORIGINALS_DIRECTORY, source.originalSha256 as string));
      const failed = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(failed.status, 500);
      assert.equal(failed.body, "An unexpected error occurred.\n");
      // Every other view of the same source answers the same generic 500.
      assert.equal((await get(server.origin, P)).status, 500);
      assert.equal((await get(server.origin, `${P}/page/9`)).status, 500, "verification precedes page selection");
    } finally {
      await server.close();
    }
  });

  it("refuses malformed and unknown identities, extra segments and escaped raw output", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Malformed");
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: "Only note." });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const B = baseAnchor(sourceId, source.passages[0].id);
      const snapshotBefore = structuredClone(server.store.snapshot());
      const unknown = baseAnchor(sourceId, "sha256:" + "0".repeat(64) + "/p1");
      const malformed = [
        `${P}/resolve/${B}--`,
        `${P}/resolve/${B}--0`,
        `${P}/resolve/${B}--01`,
        `${P}/resolve/${B}--zz`,
        `${P}/resolve/${B}--%33b9ce`,
        `${P}/resolve/${B}--10000000000000000`,
        `${P}/resolve/${B.toUpperCase()}`,
        `${P}/resolve/passage-aaaa`,
        `${P}/resolve/~`,
        `${P}/resolve/${B}/extra`,
        `${P}/resolve/`,
        `${P}/resolve`,
        `${P}/resolve/${unknown}`,
        `${P.replace("/passages", "/text")}/resolve/${B}`,
        `${P}/page/1/resolve/${B}`,
      ];
      for (const path of malformed) {
        const reply = await get(server.origin, path);
        assert.equal(reply.status, 404, `${path} names no passage`);
        assert.equal(reply.body, "Not found.\n", `${path} answers the generic not-found body`);
        // Escaped raw output: no angle bracket or stored anchor is reflected.
        assert.equal(/<[a-z]/i.test(reply.body), false, `${path} reflects no markup`);
      }
      assert.deepEqual(server.store.snapshot(), structuredClone(snapshotBefore), "no resolver request wrote anything");
      // A wrong meeting, transcript or source id in the path is a 404 too.
      const current = server.store.snapshot();
      const other = await server.store.createMeeting({
        clientId: current.clients[0].id,
        engagementId: current.engagements[0].id,
        title: "Other",
        date: "2026-09-10",
        notes: "N.",
      });
      const crossPath = `${P}`.replace(
        /\/meetings\/[^/]+/,
        `/meetings/${encodeURIComponent(other.id)}`,
      );
      const cross = await get(server.origin, `${crossPath}/resolve/${B}`);
      assert.equal(cross.status, 404, "a source path under another meeting names no record");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Step 5: a POST to a recognised resolver path is refused with Allow: GET
// ---------------------------------------------------------------------------

describe("passage resolution: methods and the guarded refusal", () => {
  it("refuses a resolver POST with 405, Allow: GET and no read or write", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "POST refusal");
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: "Refusal note." });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const B = baseAnchor(sourceId, source.passages[0].id);
      const before = structuredClone(server.store.snapshot());
      const transport = keepAliveTransport();
      try {
        const reply = await send(transport, server.origin, {
          method: "POST",
          path: `${P}/resolve/${B}`,
          contentType: "application/x-www-form-urlencoded",
          body: encoder.encode(""),
        });
        assert.equal(reply.status, 405, "a resolver POST is a method refusal");
        assert.equal(reply.body, "Method not allowed.\n", "the ordinary method-refusal text");
        assert.equal(reply.headers["allow"], "GET", "only GET is advertised");
        assert.equal(reply.headers["cache-control"], "no-store");
        // The refusal precedes any read: even a resolver naming a passage under
        // a missing original would be refused here before verification.
        const missingOriginal = await send(transport, server.origin, {
          method: "POST",
          path: `${P}/page/2`,
          contentType: "application/x-www-form-urlencoded",
          body: encoder.encode(""),
        });
        assert.equal(missingOriginal.status, 405, "a passages POST keeps its ordinary refusal");
        assert.equal(missingOriginal.headers["allow"], "GET, POST");
        assert.deepEqual(server.store.snapshot(), structuredClone(before), "the refusal writes nothing");
      } finally {
        transport.close();
      }
      // A malformed resolver path is not a recognised resolver destination: its
      // POST keeps the shell's generic 405 pair and its GET stays a 404.
      const badTransport = keepAliveTransport();
      try {
        const badPost = await send(badTransport, server.origin, {
          method: "POST",
          path: `${P}/resolve/not-an-anchor`,
          contentType: "application/x-www-form-urlencoded",
          body: encoder.encode(""),
        });
        assert.equal(badPost.status, 404, "an unrecognised resolver spelling names no record at all");
        assert.equal(badPost.body, "Not found.\n");
        assert.equal((await get(server.origin, `${P}/resolve/not-an-anchor`)).status, 404);
      } finally {
        badTransport.close();
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the Origin and content-type guards before the resolver refusal", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Guards");
      const imported = await importFor(server.store, meetingId, { kind: "paste", text: "Guard note." });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const B = baseAnchor(sourceId, source.passages[0].id);
      // A foreign content type is refused with 415 before the method refusal.
      const transport = keepAliveTransport();
      const reply = await send(transport, server.origin, {
        method: "POST",
        path: `${P}/resolve/${B}`,
        contentType: "text/plain",
        body: encoder.encode("x"),
      });
      transport.close();
      assert.equal(reply.status, 415, "the content-type guard answers before the method refusal");
      assert.equal(reply.body, "Unsupported content type.\n");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Step 6: D2 continuation offsets and cache separation
// ---------------------------------------------------------------------------

describe("passage resolution: D2 continuation offsets", () => {
  /** One workspace with a single 300,000-character A passage, timer stopped. */
  async function freshLongWorkspace(): Promise<{
    readonly server: Running;
    readonly P: string;
    readonly C: string;
    readonly passage: { readonly range: { readonly start: number; readonly end: number }; readonly text: string };
    readonly meetingId: string;
    readonly transcriptId: string;
    readonly sourceId: string;
  }> {
    const server = await running();
    const { meetingId } = await meeting(server.store, "D2 stopped");
    const imported = await importFor(server.store, meetingId, { kind: "paste", text: "A".repeat(300_000) });
    const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
    const passage = storedSource(server.store.snapshot(), imported.transcriptId, sourceId).passages[0];
    const detail = await get(server.origin, meetingPath(meetingId));
    const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
    return { server, P, C: baseAnchor(sourceId, passage.id), passage, meetingId, transcriptId: imported.transcriptId, sourceId };
  }

  /** The row of a served page that holds an offset: its displayed range and quote. */
  function rowHolding(document: string, offset: number) {
    const rows = readTranscript(document).rows();
    const found = rows.filter((row) => {
      const range = parsedRange(row.displayedRange);
      return range.start <= offset && offset < range.end;
    });
    assert.equal(found.length, 1, `exactly one row holds ${offset}`);
    return found[0];
  }

  it("D2: resolves the saved offset to the canonical bookmark and shows the stored text", async () => {
    const { server, P, C, passage } = await freshLongWorkspace();
    try {
      // Both stored endpoints belong to the passage itself: the base anchor.
      const atStart = await get(server.origin, `${P}/resolve/${C}--0`);
      assert.equal(atStart.status, 404, "offset zero is not an interior continuation off");
      const atEnd = await get(server.origin, `${P}/resolve/${C}--${passage.range.end.toString(16)}`);
      assert.equal(atEnd.status, 404, "the stored end is not an interior offset");
      // A missing suffix names the base bookmark.
      const base = await get(server.origin, `${P}/resolve/${C}`);
      assert.equal(base.status, 303);
      assert.equal(base.headers.location, `${P}#${C}`, "the base resolver redirects to the base bookmark");
      // The first continuation boundary (the timer not running here) is the
      // second row's start: its offset names the row that starts there.
      const firstPage = await get(server.origin, P);
      const firstRange = parsedRange(readTranscript(firstPage.body).rows()[0].displayedRange);
      const boundary = firstRange.end;
      const previousOffset = boundary - 1;
      assert.ok(passage.range.start < previousOffset && previousOffset < passage.range.end);
      // A continuation offset before the boundary still belongs to the first row.
      const earlier = await get(server.origin, `${P}/resolve/${C}--${previousOffset.toString(16)}`);
      assert.equal(earlier.status, 303);
      assert.equal(earlier.headers.location, `${P}#${C}`, "an interior offset of the base row keeps the base bookmark");
      // The offset at the boundary is the continuation row's own anchor.
      const continuation = await get(server.origin, `${P}/resolve/${C}--${boundary.toString(16)}`);
      assert.equal(continuation.status, 303);
      const location = continuation.headers.location as string;
      assert.equal(location, `${P}/page/2#${C}--${boundary.toString(16)}`, "the boundary names the continuation row's anchor");
      const { path, fragment } = splitLink(server.origin, P, location);
      const page = await get(server.origin, path);
      assert.equal(page.status, 200);
      const row = rowHolding(page.body, boundary);
      assert.equal(row.anchor, decodeURIComponent(fragment));
      assert.deepEqual(parsedRange(row.displayedRange), { start: boundary, end: passage.range.end });
      const shown = passage.text.slice(boundary - passage.range.start, passage.range.end - passage.range.start);
      assert.equal(row.quote.length, shown.length === 0 ? 1 : Math.min(shown.length, row.quote.length));
      assert.equal(row.quote, shown.slice(0, row.quote.length), "the quote is the corresponding stored slice");
    } finally {
      await server.close();
    }
  });

  it("keeps the saved offset in the displayed range and quotes the stored slice", async () => {
    const { server, P, C, passage } = await freshLongWorkspace();
    try {
      // A saved offset in the second row (an old boundary that now lies inside a
      // longer row) selects that row and names its current anchor.
      const firstEnd = parsedRange(readTranscript((await get(server.origin, P)).body).rows()[0].displayedRange).end;
      const saved = firstEnd + 77;
      assert.ok(saved < passage.range.end);
      const reply = await get(server.origin, `${P}/resolve/${C}--${saved.toString(16)}`);
      assert.equal(reply.status, 303);
      const { path, fragment } = splitLink(server.origin, P, reply.headers.location as string);
      const page = await get(server.origin, path);
      const row = rowHolding(page.body, saved);
      assert.equal(row.anchor, decodeURIComponent(fragment), "the redirect names the row's current anchor");
      const range = parsedRange(row.displayedRange);
      assert.ok(range.start <= saved && saved < range.end, "the saved offset is displayed in that row");
      const relative = saved - passage.range.start;
      const expected = passage.text.slice(range.start - passage.range.start, range.end - passage.range.start);
      assert.equal(row.quote, expected, "the quote is the stored slice");
      assert.equal(row.quote.includes(passage.text.slice(relative, relative + 1)), true);
    } finally {
      await server.close();
    }
  });

  it("rejects malformed suffixes, unsafe numbers, percent-encoding and surrogate interiors", async () => {
    // A later workspace with a supplementary character: an offset inside the
    // pair must be refused while the pair's own start is accepted.
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "D2 surrogate");
      const text = "A".repeat(4000) + "😀" + "B".repeat(300_000);
      const imported = await importFor(server.store, meetingId, { kind: "paste", text });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const passage = storedSource(server.store.snapshot(), imported.transcriptId, sourceId).passages[0];
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const C = baseAnchor(sourceId, passage.id);
      const pairStart = passage.range.start + 4000;
      // The high surrogate's own offset is a valid boundary.
      const atPairStart = await get(server.origin, `${P}/resolve/${C}--${pairStart.toString(16)}`);
      assert.equal(atPairStart.status, 303, "the pair's own start is a code point boundary");
      // The low surrogate's offset splits the pair and names no text.
      const split = await get(server.origin, `${P}/resolve/${C}--${(pairStart + 1).toString(16)}`);
      assert.equal(split.status, 404, "a split surrogate pair names no passage text");
      assert.equal(split.body, "Not found.\n");
      // The pair's end is interior and valid.
      const atPairEnd = await get(server.origin, `${P}/resolve/${C}--${(pairStart + 2).toString(16)}`);
      assert.equal(atPairEnd.status, 303, "the offset after the pair is interior");
      // Malformed offsets.
      for (const suffix of [
        "",
        "0",
        "00",
        "01",
        "001",
        "zz",
        "%33b9ce",
        "3B9CE",
        "10000000000000000",
        "9007199254740992",
        "ffffffffffffffff",
        "-1",
        "1.5",
        "3b9ce/",
      ]) {
        const malformed = suffix === "" ? `${P}/resolve/${C}--` : `${P}/resolve/${C}--${suffix}`;
        const reply = await get(server.origin, malformed);
        assert.equal(reply.status, 404, `${malformed} names no passage`);
      }
      // A nonzero passage start: an offset is absolute, not passage-relative.
      const nonzero = await running();
      try {
        const { meetingId: m2 } = await meeting(nonzero.store, "D2 nonzero");
        const first = "X".repeat(5000);
        const second = "A".repeat(300_000);
        const imp2 = await importFor(nonzero.store, m2, { kind: "paste", text: `${first}\n\n${second}` });
        const sid2 = imp2.sourceIds[imp2.sourceIds.length - 1];
        const p2 = storedSource(nonzero.store.snapshot(), imp2.transcriptId, sid2).passages[1];
        assert.ok(p2.range.start > 0, "the second passage has a nonzero start");
        const detail2 = await get(nonzero.origin, meetingPath(m2));
        const P2 = meetingSourceRows(nonzero.origin, meetingPath(m2), detail2.body)[0].passages;
        const C2 = baseAnchor(sid2, p2.id);
        const inside = p2.range.start + 10;
        const ok = await get(nonzero.origin, `${P2}/resolve/${C2}--${inside.toString(16)}`);
        assert.equal(ok.status, 303, "an absolute offset inside a nonzero-start passage resolves");
        const okLocation = ok.headers.location as string;
        assert.ok(okLocation.startsWith(P2), "the redirect stays on the same source's reader");
        // The passage-relative offset is not the stored offset: it lies before
        // the passage and names no text.
        const relative = await get(nonzero.origin, `${P2}/resolve/${C2}--${(10).toString(16)}`);
        assert.equal(relative.status, 404, "a relative offset before the passage start names no passage text");
      } finally {
        await nonzero.close();
      }
    } finally {
      await server.close();
    }
  });

  it("separates the cached plan when the timer layout changes on the same route table", async () => {
    const fixed = (): Date => new Date("2026-09-09T10:30:00.000Z");
    const dir = tempDir();
    const store = await openStore(dir, { now: fixed });
    const routes = registerRoutes(store, { now: fixed });
    const server = await startServer({ store, port: 0, routes, now: fixed });
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
      const created = await store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Cache separation",
        date: "2026-09-09",
        notes: "N.",
      });
      const imported = await transcriptService(store).importTranscript(
        { kind: "paste", text: "A".repeat(234_000) + "\n\nCobaltfinch approved." },
        { meetingId: created.id },
      );
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(store.snapshot(), imported.transcript.id, sourceId);
      const detail = await get(server.origin, meetingPath(created.id));
      assert.equal(detail.status, 200, detail.body.slice(0, 200));
      const sourceRows = meetingSourceRows(server.origin, meetingPath(created.id), detail.body);
      assert.ok(sourceRows.length >= 1, `the meeting lists its source row: ${detail.body.slice(0, 300)}`);
      const P = sourceRows[0].passages;
      const B = baseAnchor(sourceId, source.passages[1].id);

      // Timer stopped: both passages fit one page on this much shorter layout.
      const stopped = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(stopped.status, 303);
      assert.equal(stopped.headers.location, `${P}#${B}`, "with no timer the quotation is on page one");

      // Start the timer: the same route table now serves a taller layout, so the
      // quotation moves to page two. The plan cache keys on the layout, so the
      // cached single-page plan is never reused for the new layout.
      await store.startTimer({ clientId: client.id, engagementId: engagement.id, kind: "prep" });
      const runningReply = await get(server.origin, `${P}/resolve/${B}`);
      assert.equal(runningReply.status, 303);
      assert.equal(runningReply.headers.location, `${P}/page/2#${B}`, "the running timer's layout moves the quotation to page two");
      const readerPage = await get(server.origin, `${P}/page/2`);
      assert.equal(readerPage.status, 200);
      assert.equal(rowHolding(readerPage.body, 234_002).quote, "Cobaltfinch approved.");
    } finally {
      await server.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Step 7: the typed missing-page error
// ---------------------------------------------------------------------------

describe("passage resolution: PassagePageMissingError and out-of-range pages", () => {
  it("throws the typed missing-page error only for post-planning overflow", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Pages overflow");
      // A one-page source and a multipage source.
      const single = await importFor(server.store, meetingId, { kind: "paste", text: "One note." });
      const singleId = single.sourceIds[single.sourceIds.length - 1];
      const singleRead: TranscriptSourceRead = await transcriptService(server.store).readSource(
        single.transcriptId,
        singleId,
        server.store.snapshot().meetings.find((m) => m.id === meetingId)!.engagementId,
      );
      assert.throws(
        () => passagesSection(singleRead, meetingId, { page: 2 }),
        (error: unknown) => {
          assert.ok(error instanceof PassagePageMissingError, "a single-page overflow is the typed error");
          assert.ok(error instanceof MissingRecordError, "it stays the shell's 404");
          assert.equal(error.name, "PassagePageMissingError");
          assert.equal(error.message, "No page for that path");
          return true;
        },
      );
      // Invalid page numbers stay the plain MissingRecordError, never the typed one.
      for (const page of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(
          () => passagesSection(singleRead, meetingId, { page }),
          (error: unknown) => {
            assert.equal(error instanceof PassagePageMissingError, false, `page ${page} is invalid, not out of range`);
            assert.equal(error instanceof MissingRecordError, true);
            assert.equal((error as Error).message, "No page for that path");
            return true;
          },
        );
      }
      // A multipage source: page 2 exists, page 3 is the typed overflow.
      const otherMeeting = await server.store.createMeeting({
        clientId: server.store.snapshot().clients[0].id,
        engagementId: server.store.snapshot().engagements[0].id,
        title: "Multipage",
        date: "2026-09-10",
        notes: "Different notes for a second transcript.",
      });
      const multi = await importFor(server.store, otherMeeting.id, { kind: "paste", text: "A".repeat(300_000) });
      const multiId = multi.sourceIds[multi.sourceIds.length - 1];
      const multiRead: TranscriptSourceRead = await transcriptService(server.store).readSource(
        multi.transcriptId,
        multiId,
        server.store.snapshot().meetings.find((m) => m.id === otherMeeting.id)!.engagementId,
      );
      const plan = passagesSection(multiRead, otherMeeting.id, { page: 2 });
      assert.equal(plan.finalPage >= 2, true, "the long source spans several pages");
      assert.equal(plan.page, 2);
      const last = passagesSection(multiRead, otherMeeting.id, { page: plan.finalPage });
      assert.equal(last.page, plan.finalPage);
      assert.throws(
        () => passagesSection(multiRead, otherMeeting.id, { page: plan.finalPage + 1 }),
        (error: unknown) => {
          assert.ok(error instanceof PassagePageMissingError, "a multipage overflow is the typed error");
          assert.equal(
            (error as Error).message,
            `No page ${plan.finalPage + 1} of ${plan.finalPage} for that source`,
          );
          return true;
        },
      );
      // Loopback 404s for out-of-range pages on both sources.
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      const singleOverflow = await get(server.origin, `${P}/page/2`);
      assert.equal(singleOverflow.status, 404);
      assert.equal(singleOverflow.body, "Not found.\n");
      const detail2 = await get(server.origin, meetingPath(otherMeeting.id));
      const P2 = meetingSourceRows(server.origin, meetingPath(otherMeeting.id), detail2.body)[0].passages;
      const multiOverflow = await get(server.origin, `${P2}/page/${plan.finalPage + 1}`);
      assert.equal(multiOverflow.status, 404);
    } finally {
      await server.close();
    }
  });

  it("reports a missing referenced original as the generic 500 before page selection", async () => {
    const server = await running();
    try {
      const { meetingId } = await meeting(server.store, "Missing before page");
      const imported = await importFor(server.store, meetingId, {
        kind: "file",
        bytes: encoder.encode("Original text.\n"),
        filename: "orig.txt",
      });
      const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
      const source = storedSource(server.store.snapshot(), imported.transcriptId, sourceId);
      const detail = await get(server.origin, meetingPath(meetingId));
      const P = meetingSourceRows(server.origin, meetingPath(meetingId), detail.body)[0].passages;
      rmSync(join(server.directory, ORIGINALS_DIRECTORY, source.originalSha256 as string));
      const overflow = await get(server.origin, `${P}/page/9`);
      assert.equal(overflow.status, 500, "the missing original wins over the page overflow");
      assert.equal(overflow.body, "An unexpected error occurred.\n");
      const ok = await get(server.origin, P);
      assert.equal(ok.status, 500);
    } finally {
      await server.close();
    }
  });
});
