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
import { get, meetingSourceRows, renderedPassages, splitLink, unescapeHtml } from "./fixtures/transcript-http.ts";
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
