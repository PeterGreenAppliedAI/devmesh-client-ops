/**
 * The operation body preparation path over the real running application: one
 * synchronous fatal UTF-8 decode and one JSON parse of a completed oversized
 * attach_transcript body, the shell's qualification and plain 413 refusal, the
 * ordinary JSON 400 replies, the 16,385-byte padded envelope reaching normal
 * validation, and a custom byte-only operations slot keeping the public route
 * contract.
 *
 * The direct empty-store `list_clients` check stays in `test/ops-reply.test.ts`.
 * Every string here is invented, and every fixture is a temporary workspace.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { DEFAULT_MAX_BODY_BYTES, startServer, type OpsOperationRoute, type Routes } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { keepAliveTransport, send, type Reply, type Transport } from "./fixtures/transcript-http.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly origin: string;
  readonly store: Store;
  readonly transport: Transport;
  close(): Promise<void>;
}

/**
 * Start one real server over a temporary store and one kept-alive transport.
 * The default route table is `registerRoutes(store)`; a custom byte-only
 * operations slot is supplied by patching that table.
 */
async function startFixture(patch?: (routes: Routes) => Routes): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "ops-body-parsing-"));
  roots.push(dir);
  const store = await openStore(dir);
  const registered = registerRoutes(store);
  const routes = patch === undefined ? registered : patch(registered);
  const server = await startServer({ store, port: 0, routes });
  const transport = keepAliveTransport();
  let closed = false;
  return {
    origin: server.origin,
    store,
    transport,
    async close() {
      if (closed) return;
      closed = true;
      transport.close();
      await server.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const OPS_PATH = "/api/ops";

/** One POST to the JSON operation endpoint, keeping the body's exact bytes. */
function postOps(f: Fixture, body: Uint8Array, options: { readonly chunked?: boolean } = {}): Promise<Reply> {
  return send(f.transport, f.origin, {
    method: "POST",
    path: OPS_PATH,
    contentType: "application/json",
    body,
    chunked: options.chunked === true,
    responseCap: 1024 * 1024,
    deadlineMs: 10000,
  });
}

/** Seed North / Build / Launch and one visible meeting, meeting-1, without a transcript. */
async function seedMeeting(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createMeeting({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Review",
    date: "2026-12-21",
    notes: "Keep these notes",
  });
}

const ATTACH_TEXT = "Ada: approved.\n".repeat(2000);

describe("operations: one decode and one parse for a completed oversized attachment body", () => {
  it("D1: decodes and parses an arguments-first chunked attachment once and stores the exact text", async () => {
    const f = await startFixture();
    try {
      await seedMeeting(f.store);
      const serialized = JSON.stringify({
        arguments: { meetingId: "meeting-1", text: ATTACH_TEXT },
        operation: "attach_transcript",
      });
      const wire = Buffer.from(serialized, "utf8");
      assert.ok(wire.byteLength > DEFAULT_MAX_BODY_BYTES, "the request body is above the ordinary limit");

      // Instrument only this one request: every full-body decode of the exact
      // wire bytes and every parse of the exact serialized text is counted.
      // Bounded prefix inspection, response decoding and store documents use
      // neither the complete bytes nor this text, so they stay excluded.
      const originalDecode = TextDecoder.prototype.decode;
      const originalParse = JSON.parse;
      let completeBodyDecodes = 0;
      let completeBodyParses = 0;
      const decodeModes: Array<{ readonly encoding: string; readonly fatal: boolean }> = [];
      TextDecoder.prototype.decode = function (this: TextDecoder, ...args: Parameters<TextDecoder["decode"]>): string {
        const input = args[0];
        if (input instanceof Uint8Array && Buffer.from(input).equals(wire)) {
          completeBodyDecodes += 1;
          decodeModes.push({ encoding: this.encoding, fatal: this.fatal });
        }
        return originalDecode.apply(this, args);
      };
      const instrumentedParse = function (text: string, reviver?: unknown): unknown {
        if (text === serialized) completeBodyParses += 1;
        return reviver === undefined
          ? (originalParse as unknown as (value: string) => unknown)(text)
          : (originalParse as unknown as (value: string, reviver: unknown) => unknown)(text, reviver);
      };
      (JSON as unknown as { parse: typeof instrumentedParse }).parse = instrumentedParse;

      let reply: Reply;
      try {
        reply = await postOps(f, wire, { chunked: true });
      } finally {
        TextDecoder.prototype.decode = originalDecode;
        JSON.parse = originalParse;
      }

      assert.equal(reply.status, 200);
      assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(reply.body, '{"result":{"meetingId":"meeting-1","outcome":"attached"}}');
      assert.equal(completeBodyDecodes, 1, "the complete body is decoded once");
      assert.deepEqual(decodeModes, [{ encoding: "utf-8", fatal: true }], "the one decode is fatal UTF-8");
      assert.equal(completeBodyParses, 1, "the complete body is parsed once");

      const snapshot = f.store.snapshot();
      assert.equal(snapshot.meetings.find((entry) => entry.id === "meeting-1")?.title, "Review");
      const transcripts = snapshot.transcripts ?? [];
      assert.equal(transcripts.length, 1, "exactly one transcript is stored");
      assert.equal(transcripts[0].meetingId, "meeting-1");
      assert.equal(transcripts[0].sources.length, 1, "the transcript carries one source");
      assert.equal(transcripts[0].sources[0].originalText, ATTACH_TEXT, "the original text is retained exactly");
    } finally {
      await f.close();
    }
  });
});

describe("operations: the shell's qualification and the ordinary JSON refusals", () => {
  it("D2: refuses an oversized search_records body and an incomplete attachment candidate with the plain 413", async () => {
    const f = await startFixture();
    try {
      const query = "attach_transcript" + "q".repeat(DEFAULT_MAX_BODY_BYTES);
      const otherOperation = Buffer.from(
        JSON.stringify({ arguments: { query }, operation: "search_records" }),
        "utf8",
      );
      assert.ok(otherOperation.byteLength > DEFAULT_MAX_BODY_BYTES);
      const first = await postOps(f, otherOperation);
      assert.equal(first.status, 413);
      assert.equal(first.body, "The request body is too large.\n");
      assert.equal(first.headers["content-type"], "text/plain; charset=utf-8");

      const incomplete = Buffer.from(
        '{"operation":"attach_transcript","arguments":{"meetingId":"meeting-1","text":"' +
          "x".repeat(DEFAULT_MAX_BODY_BYTES),
        "utf8",
      );
      assert.ok(incomplete.byteLength > DEFAULT_MAX_BODY_BYTES);
      const second = await postOps(f, incomplete);
      assert.equal(second.status, 413);
      assert.equal(second.body, "The request body is too large.\n");
      assert.equal(second.headers["content-type"], "text/plain; charset=utf-8");
    } finally {
      await f.close();
    }
  });

  it("D3: reaches normal validation for a qualified attachment envelope padded to 16,385 bytes", async () => {
    const f = await startFixture();
    try {
      await seedMeeting(f.store);
      const unpadded = JSON.stringify({ operation: "attach_transcript", arguments: { meetingId: "meeting-1" } });
      const padding = 16385 - Buffer.byteLength(unpadded, "utf8");
      assert.ok(padding > 0);
      const body = Buffer.from(unpadded + " ".repeat(padding), "utf8");
      assert.equal(body.byteLength, 16385);

      const reply = await postOps(f, body);
      assert.equal(reply.status, 400);
      assert.equal(reply.body, '{"error":"Missing argument: text."}');
      assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");

      const snapshot = f.store.snapshot();
      assert.equal((snapshot.transcripts ?? []).length, 0, "the meeting remains without a transcript");
      assert.ok(snapshot.meetings.some((entry) => entry.id === "meeting-1"));
    } finally {
      await f.close();
    }
  });

  it("D4: answers an ordinary body containing byte 0xff as invalid UTF-8 and keeps the ordinary JSON 400s", async () => {
    const f = await startFixture();
    try {
      const invalidUtf8 = await postOps(f, Buffer.from([0x7b, 0xff, 0x7d]));
      assert.equal(invalidUtf8.status, 400);
      assert.equal(invalidUtf8.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(invalidUtf8.body, '{"error":"The request body is not valid UTF-8."}');

      const malformed = await postOps(f, Buffer.from("{", "utf8"));
      assert.equal(malformed.status, 400);
      assert.equal(malformed.body, '{"error":"The request body is not valid JSON."}');

      const listed = await postOps(
        f,
        Buffer.from(JSON.stringify({ operation: "list_clients", arguments: {} }), "utf8"),
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body, '{"result":{"clients":[]}}');
    } finally {
      await f.close();
    }
  });
});

describe("operations: a custom byte-only operations slot", () => {
  it("receives each ordinary and qualified oversized body once with identical bytes and no unqualified oversized body", async () => {
    const seen: Uint8Array[] = [];
    const custom: OpsOperationRoute = {
      method: "POST",
      run(bytes) {
        seen.push(Buffer.from(bytes));
        return { status: 200, body: JSON.stringify({ custom: seen.length }) };
      },
    };
    const f = await startFixture((routes) => ({ ...routes, ops: { post: custom } }));
    try {
      const ordinary = Buffer.from(JSON.stringify({ operation: "list_clients", arguments: {} }), "utf8");
      const first = await postOps(f, ordinary);
      assert.equal(first.status, 200);
      assert.equal(first.body, '{"custom":1}');
      assert.equal(seen.length, 1);
      assert.ok(Buffer.from(seen[0]).equals(ordinary), "the ordinary body reaches the slot unchanged");

      const text = 'Tab\there \u00e9 "quoted" \\ end\r\nnext ' + "tail ".repeat(4000);
      const serialized =
        "{\n" +
        '  "arguments": {\n' +
        '    "meetingId": "meeting-1",\n' +
        `    "text": ${JSON.stringify(text)}\n` +
        "  },\n" +
        '  "operation": "attach_transcript"\n' +
        "}";
      const oversized = Buffer.from(serialized, "utf8");
      assert.ok(oversized.byteLength > DEFAULT_MAX_BODY_BYTES);
      const second = await postOps(f, oversized);
      assert.equal(second.status, 200);
      assert.equal(second.body, '{"custom":2}');
      assert.equal(seen.length, 2);
      assert.ok(Buffer.from(seen[1]).equals(oversized), "the qualified oversized body reaches the slot unchanged");

      const query = "attach_transcript" + "q".repeat(DEFAULT_MAX_BODY_BYTES);
      const foreign = Buffer.from(
        JSON.stringify({ arguments: { query }, operation: "search_records" }),
        "utf8",
      );
      const refused = await postOps(f, foreign);
      assert.equal(refused.status, 413);
      assert.equal(refused.body, "The request body is too large.\n");

      const incomplete = Buffer.from(
        '{"operation":"attach_transcript","arguments":{"meetingId":"meeting-1","text":"' +
          "x".repeat(DEFAULT_MAX_BODY_BYTES),
        "utf8",
      );
      const refusedIncomplete = await postOps(f, incomplete);
      assert.equal(refusedIncomplete.status, 413);
      assert.equal(refusedIncomplete.body, "The request body is too large.\n");
      assert.equal(seen.length, 2, "neither unqualified oversized body reaches the custom slot");
    } finally {
      await f.close();
    }
  });
});

describe("operations: replacing run removes eligibility for prepared dispatch", () => {
  it("keeps the byte contract for a spread-based override that refuses the oversized attachment and stores nothing", async () => {
    const seen: Uint8Array[] = [];
    const f = await startFixture((routes) => {
      const builtIn = routes.ops?.post;
      assert.ok(builtIn !== undefined, "the built-in operations slot is registered");
      // A spread override copies every own property the built-in slot carries,
      // its private symbols included, and replaces only `run`. Prepared
      // dispatch is associated with the built-in run function itself, so this
      // replacement removes eligibility and the slot keeps the byte contract.
      const override: OpsOperationRoute = {
        ...builtIn,
        run(bytes) {
          seen.push(Buffer.from(bytes));
          return { status: 413, body: JSON.stringify({ error: "Refused by the custom run." }) };
        },
      };
      return { ...routes, ops: { post: override } };
    });
    try {
      await seedMeeting(f.store);
      const serialized =
        "{\n" +
        '  "arguments": {\n' +
        '    "meetingId": "meeting-1",\n' +
        `    "text": ${JSON.stringify(ATTACH_TEXT)}\n` +
        "  },\n" +
        '  "operation": "attach_transcript"\n' +
        "}";
      const oversized = Buffer.from(serialized, "utf8");
      assert.ok(oversized.byteLength > DEFAULT_MAX_BODY_BYTES, "the body is above the ordinary limit");

      const reply = await postOps(f, oversized);
      assert.equal(reply.status, 413);
      assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(reply.body, '{"error":"Refused by the custom run."}');
      assert.equal(seen.length, 1, "the replaced run receives the request once");
      assert.ok(Buffer.from(seen[0]).equals(oversized), "the replaced run receives the original bytes");

      const snapshot = f.store.snapshot();
      assert.equal((snapshot.transcripts ?? []).length, 0, "no transcript is stored");
      assert.ok(snapshot.meetings.some((entry) => entry.id === "meeting-1"));
    } finally {
      await f.close();
    }
  });
});
