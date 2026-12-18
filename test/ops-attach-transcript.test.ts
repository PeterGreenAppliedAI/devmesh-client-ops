/**
 * The attach_transcript operation of the loopback JSON endpoint, over the real
 * running web application and the real MCP stdio bridge: MCP discovery of the
 * closed two-field schema, one-block successes, direct JSON refusals compared
 * with the committed snapshot and workspace document, the bounded JSON body
 * collection for candidate attachments only, and persistence across a reopen.
 *
 * Every string here is invented, and every fixture is a temporary workspace.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";
import { DEFAULT_MAX_BODY_BYTES } from "../src/server.ts";
import { MAX_CONTENT_BYTES } from "../src/transcript.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { get, renderedPassages, splitLink } from "./fixtures/transcript-http.ts";
import { readSearch } from "./collection-page.ts";
import { readRecord } from "./record-page.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

async function withHarness(run: (started: McpHarness) => Promise<void>): Promise<void> {
  const started = await startHarness();
  opened.push(started);
  try {
    await run(started);
  } finally {
    await started.close();
  }
}

/** The one text block of an SDK tool result. */
function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

interface RawReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** One raw HTTP exchange over a new connection, with an optional explicit content length. */
function sendRaw(
  origin: string,
  method: string,
  path: string,
  body: string | Buffer,
  options: { readonly contentType?: string; readonly declaredLength?: number } = {},
): Promise<RawReply> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: url.host };
    if (method === "POST") {
      headers["content-type"] = options.contentType ?? "application/json";
      headers.origin = origin;
    }
    if (options.declaredLength !== undefined) headers["content-length"] = String(options.declaredLength);
    const req = httpRequest(
      { hostname: url.hostname, port: Number(url.port), method, path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (Buffer.isBuffer(body) || typeof body === "string") req.end(body);
    else req.end();
  });
}

function postJson(origin: string, payload: unknown): Promise<RawReply> {
  return sendRaw(origin, "POST", "/api/ops", JSON.stringify(payload));
}

function getHtml(origin: string, path: string): Promise<string> {
  return sendRaw(origin, "GET", path, "").then((reply) => reply.body);
}

/** A chunked POST to /api/ops over a raw socket, optionally left unterminated. */
function chunkedOps(origin: string, parts: readonly string[], terminate: boolean): Promise<RawReply> {
  const url = new URL(origin);
  const head = [
    "POST /api/ops HTTP/1.1",
    `Host: ${url.host}`,
    `Origin: ${origin}`,
    "Content-Type: application/json",
    "Transfer-Encoding: chunked",
    "",
    "",
  ].join("\r\n");
  const writes = parts.map((part) => `${Buffer.byteLength(part).toString(16)}\r\n${part}\r\n`);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    const chunks: Buffer[] = [];
    let settled = false;
    let index = 0;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const pump = (): void => {
      while (!settled && index < writes.length) {
        if (!socket.write(writes[index++])) {
          socket.once("drain", pump);
          return;
        }
      }
      if (!settled && terminate) socket.write("0\r\n\r\n");
    };
    socket.on("connect", () => {
      socket.write(head);
      pump();
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const lines = buffer.subarray(0, end).toString("utf8").split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const at = line.indexOf(":");
        if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      const body = buffer.subarray(end + 4);
      const declared = headers["content-length"];
      if (declared === undefined || body.byteLength < Number(declared)) return;
      settled = true;
      socket.destroy();
      resolve({ status: Number(lines[0]?.split(" ")[1] ?? 0), headers, body: body.toString("utf8") });
    });
    socket.on("error", fail);
    socket.setTimeout(8000, () => fail(new Error("timed out reading the chunked reply")));
  });
}

/** Seed North / Build / Launch, then one meeting under the given project. */
async function seed(store: Store, project: "Launch" | "Paused" = "Launch"): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  if (project === "Paused") await store.createProject({ engagementId: "engagement-1", name: "Paused" });
}

const REVIEW_TEXT = "  Ada: Cobaltfinch approved.\r\n\r\nSam: " + "x".repeat(16384);
const EXPECTED_D1 = JSON.stringify({ meetingId: "meeting-1", outcome: "attached" });

describe("operations: attach_transcript discovery and D1", () => {
  it("advertises 17 tools with a closed two-field schema and attaches literal text through MCP", async () => {
    await withHarness(async (started) => {
      await seed(started.store);
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Review",
        date: "2026-12-21",
        notes: "Keep these notes",
      });

      const listed = await started.client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      assert.equal(names.length, 17, "exactly 17 tools are advertised");
      assert.ok(names.includes("attach_transcript"));
      const tool = listed.tools.find((entry) => entry.name === "attach_transcript");
      assert.ok(tool !== undefined);
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, { readonly type: string; readonly description: string }>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schema = tool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(schema.properties), ["meetingId", "text"]);
      assert.deepEqual([...schema.required], ["meetingId", "text"]);
      assert.equal(schema.additionalProperties, false);
      assert.equal(schema.properties.meetingId.type, "string");
      assert.equal(schema.properties.text.type, "string");
      for (const word of [
        "get_engagement",
        "get_project",
        "create_meeting",
        "10,485,760",
        "attached",
        "reused",
        "new_source",
        "Word and PDF",
        "literally",
        "path-like",
        "meetingId",
        "outcome",
      ]) {
        assert.ok(JSON.stringify(tool).includes(word), `discovery names ${word}`);
      }

      const outcome = await started.client.callTool({
        name: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: REVIEW_TEXT },
      });
      assert.notEqual(outcome.isError, true);
      assert.equal(singleText(outcome), EXPECTED_D1, "one successful text block carries the two projected fields");

      const snapshot = started.store.snapshot();
      const meeting = snapshot.meetings.find((entry) => entry.id === "meeting-1");
      assert.ok(meeting !== undefined);
      assert.equal(meeting.title, "Review");
      assert.equal(meeting.notes, "Keep these notes");
      const transcripts = snapshot.transcripts ?? [];
      assert.equal(transcripts.length, 1);
      assert.equal(transcripts[0].meetingId, "meeting-1");
      assert.equal(transcripts[0].sources.length, 1);
      assert.equal(transcripts[0].sources[0].format, "paste");
      assert.equal(transcripts[0].sources[0].originalText, REVIEW_TEXT, "the original text is retained exactly");
      const last = (snapshot.activity ?? [])[(snapshot.activity ?? []).length - 1];
      assert.ok(last !== undefined);
      assert.equal(last.action, "edit");
      assert.equal(last.targetKind, "meeting");
      assert.equal(last.targetId, "meeting-1");

      const meetingPage = await getHtml(started.origin, "/meetings/meeting-1");
      const rows = readRecord(meetingPage).sourceRows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].formatLabel, "Pasted text");
      assert.equal(rows[0].format, "paste");

      const searchReply = await get(started.origin, "/search?q=Cobaltfinch");
      assert.equal(searchReply.status, 200);
      const passages = readSearch(searchReply.body).group("Passages");
      assert.notEqual(passages, undefined, "the match is drawn under Passages");
      assert.equal(passages!.rows.length, 1, "one Passages hit");
      const hit = passages!.rows[0];
      const linked = hit.field("Source")?.links ?? [];
      assert.equal(linked.length, 1, "the passage row links its source reader");
      const { path, fragment } = splitLink(started.origin, "/search", linked[0].href);
      assert.notEqual(fragment, "");
      const reader = await get(started.origin, path);
      assert.equal(reader.status, 200);
      const targets = renderedPassages(reader.body).filter((row) => row.anchor === decodeURIComponent(fragment));
      assert.equal(targets.length, 1);
      assert.equal(targets[0].text, "Ada: Cobaltfinch approved.");
    });
  });
});

describe("operations: attach_transcript refusals on a visible meeting", () => {
  it("answers missing, type, blank, unknown-field, unknown-target, literal-path and content refusals unchanged", async () => {
    await withHarness(async (started) => {
      await seed(started.store, "Launch");
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Review",
        date: "2026-12-21",
        notes: "Keep these notes",
      });
      // meeting-2 under archived project-2 for the D2 acceptance.
      await started.store.createProject({ engagementId: "engagement-1", name: "Paused" });
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-2",
        title: "Under paused",
        date: "2026-12-20",
      });
      await started.store.setArchived("project", "project-2", true);
      // meeting-3 awaiting its first transcript for the D3 acceptance.
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Awaiting",
        date: "2026-12-19",
      });

      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = readFileSync(join(started.directory, "workspace.json"), "utf8");

      const cases: Array<[Record<string, unknown>, number, string]> = [
        [{ meetingId: "meeting-1" }, 400, "Missing argument: text."],
        [{ text: "Ada: hello." }, 400, "Missing argument: meetingId."],
        [{ meetingId: "meeting-1", text: 7 }, 400, "Argument text must be a string."],
        [{ meetingId: 7, text: "Ada: hello." }, 400, "Argument meetingId must be a string."],
        [{ meetingId: "meeting-1", text: "" }, 400, "Argument text must not be blank."],
        [{ meetingId: "meeting-1", text: " \t\n" }, 400, "Argument text must not be blank."],
        [{ meetingId: "   ", text: "Ada: hello." }, 400, "Argument meetingId must not be blank."],
        [{ meetingId: "meeting-1", text: "Ada: hello.", file: "x.txt" }, 400, "Unknown argument: file."],
        [{ meetingId: "meeting-1", text: "Ada: hello.", filename: "x.txt" }, 400, "Unknown argument: filename."],
        [{ meetingId: "meeting-1", text: "Ada: hello.", path: "/etc/passwd" }, 400, "Unknown argument: path."],
        [{ meetingId: "meeting-1", text: "Ada: hello.", parentId: "engagement-1" }, 400, "Unknown argument: parentId."],
        [{ meetingId: "meeting-1", text: "Ada: hello.", archived: true }, 400, "Unknown argument: archived."],
        [{ meetingId: "meeting-99", text: "Ada: hello." }, 404, "Unknown meeting meeting-99."],
        [{ meetingId: "meeting-2", text: "Ada: Review complete." }, 404, "Unknown meeting meeting-2."],
        [
          { meetingId: "meeting-1", text: "\ud800" },
          400,
          "The pasted text is not well-formed Unicode (it contains a lone surrogate); import pasted text, or a UTF-8 .txt or .md file.",
        ],
      ];
      for (const [args, status, error] of cases) {
        const reply = await postJson(started.origin, { operation: "attach_transcript", arguments: args });
        assert.equal(reply.status, status, JSON.stringify(args));
        assert.deepEqual(JSON.parse(reply.body), { error }, JSON.stringify(args));
      }
      const mcpArchived = await callError(started, "attach_transcript", {
        meetingId: "meeting-2",
        text: "Ada: Review complete.",
      });
      assert.equal(mcpArchived, "Unknown meeting meeting-2.");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(readFileSync(join(started.directory, "workspace.json"), "utf8"), documentBefore);

      // Literal path-like text is attached as text, never read as a path.
      const pathText = "/etc/passwd\n";
      const attached = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: pathText },
      });
      assert.equal(attached.status, 200);
      assert.deepEqual(JSON.parse(attached.body), { result: { meetingId: "meeting-1", outcome: "attached" } });
      const meeting = started.store.snapshot().meetings.find((entry) => entry.id === "meeting-1");
      assert.equal(meeting?.notes, "Keep these notes", "the meeting metadata is preserved");
      const source = (started.store.snapshot().transcripts ?? [])
        .find((entry) => entry.meetingId === "meeting-1")
        ?.sources[0];
      assert.equal(source?.originalText, pathText, "the path-like text is stored literally");

      // Escaped JSON text is decoded once and attached literally.
      const escaped = 'Ada: "Cobaltfinch" \\ line\n\u00e9 end';
      const attachedEscaped = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-3", text: escaped },
      });
      assert.equal(attachedEscaped.status, 200);
      assert.deepEqual(JSON.parse(attachedEscaped.body), { result: { meetingId: "meeting-3", outcome: "attached" } });
      const escapedSource = (started.store.snapshot().transcripts ?? [])
        .find((entry) => entry.meetingId === "meeting-3")
        ?.sources[0];
      assert.equal(escapedSource?.originalText, escaped);

      // An exact repeat reuses the stored source: zero new sources, zero new events.
      const countSources = (): number =>
        (started.store.snapshot().transcripts ?? []).find((entry) => entry.meetingId === "meeting-3")?.sources.length ?? 0;
      const events = (started.store.snapshot().activity ?? []).length;
      const repeated = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-3", text: escaped },
      });
      assert.equal(repeated.status, 200);
      assert.deepEqual(JSON.parse(repeated.body), { result: { meetingId: "meeting-3", outcome: "reused" } });
      assert.equal(countSources(), 1);
      assert.equal((started.store.snapshot().activity ?? []).length, events);

      // A distinct whitespace-equivalent original adds a source to the same meeting.
      const variant = escaped.replace(" ", "\n   ");
      const newSource = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-3", text: variant },
      });
      assert.equal(newSource.status, 200);
      assert.deepEqual(JSON.parse(newSource.body), { result: { meetingId: "meeting-3", outcome: "new_source" } });
      assert.equal(countSources(), 2);

      // Canonical reuse aimed at another meeting returns that canonical meeting's committed id.
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Second",
        date: "2026-12-18",
      });
      const reused = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-4", text: escaped },
      });
      assert.equal(reused.status, 200);
      assert.deepEqual(JSON.parse(reused.body), { result: { meetingId: "meeting-3", outcome: "reused" } });
      const target = started.store.snapshot().meetings.find((entry) => entry.id === "meeting-4");
      assert.equal(
        (started.store.snapshot().transcripts ?? []).some((entry) => entry.meetingId === "meeting-4"),
        false,
        "the other meeting holds no transcript",
      );
      assert.equal(target?.title, "Second");

      // Different content aimed at a meeting that already holds a transcript is refused.
      const different = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: "Ada: another subject entirely." },
      });
      assert.equal(different.status, 400);
      assert.match((JSON.parse(different.body) as { error: string }).error, /already holds a transcript of different content/);
    });
  });
});

describe("operations: attach_transcript D3 oversized paste and JSON body limits", () => {
  it("refuses 10,485,761 content bytes with 413 and leaves the meeting unchanged", async () => {
    await withHarness(async (started) => {
      await seed(started.store);
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Awaiting",
        date: "2026-12-19",
      });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = readFileSync(join(started.directory, "workspace.json"), "utf8");
      const text = "é".repeat(5242880) + "!";
      const reply = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-1", text },
      });
      assert.equal(reply.status, 413);
      assert.equal(
        reply.body,
        JSON.stringify({
          error: "The original content is 10485761 bytes; it must be at most 10485760 bytes. Nothing was truncated.",
        }),
      );
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(readFileSync(join(started.directory, "workspace.json"), "utf8"), documentBefore);
    });
  });

  it("accepts exactly 10,485,760 content bytes, escaped JSON, both member orders and a chunked body above 16 KiB", async () => {
    await withHarness(async (started) => {
      await seed(started.store);
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Awaiting",
        date: "2026-12-19",
      });

      // Exactly the inclusive content limit.
      const exact = "b".repeat(MAX_CONTENT_BYTES);
      const reply = await postJson(started.origin, {
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: exact },
      });
      assert.equal(reply.status, 200);
      assert.deepEqual(JSON.parse(reply.body), { result: { meetingId: "meeting-1", outcome: "attached" } });
      const first = (started.store.snapshot().transcripts ?? []).find((entry) => entry.meetingId === "meeting-1");
      const firstText = first?.sources[0]?.originalText ?? "";
      assert.equal(firstText.length, MAX_CONTENT_BYTES);

      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Second review",
        date: "2026-12-18",
      });

      // Escaped JSON text with arguments first, in a chunked body above the ordinary limit.
      const text = 'Ada: "Cobaltfinch" approved.\n\nSam: ' + 'done.\n'.repeat(4000);
      const payload =
        "{" +
        JSON.stringify("arguments") +
        ":" +
        JSON.stringify({ meetingId: "meeting-2", text }) +
        "," +
        JSON.stringify("operation") +
        ':"attach_transcript"}';
      assert.ok(Buffer.byteLength(payload) > DEFAULT_MAX_BODY_BYTES, "the chunked body is above the ordinary limit");
      const chunkSize = 4096;
      const parts: string[] = [];
      for (let at = 0; at < payload.length; at += chunkSize) parts.push(payload.slice(at, at + chunkSize));
      const chunked = await chunkedOps(started.origin, parts, true);
      assert.equal(chunked.status, 200);
      assert.deepEqual(JSON.parse(chunked.body), { result: { meetingId: "meeting-2", outcome: "attached" } });
      const second = (started.store.snapshot().transcripts ?? []).find((entry) => entry.meetingId === "meeting-2");
      assert.equal(second?.sources[0]?.originalText, text, "escaped JSON decodes to the literal text");
    });
  });

  it("enforces the inclusive wire ceiling and refuses non-candidate oversized bodies", async () => {
    await withHarness(async (started) => {
      await seed(started.store);
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Awaiting",
        date: "2026-12-19",
      });
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Second",
        date: "2026-12-18",
      });
      const ceiling = 6 * MAX_CONTENT_BYTES + DEFAULT_MAX_BODY_BYTES;

      // Exactly the wire ceiling: trailing JSON whitespace after a small candidate envelope.
      const envelope = JSON.stringify({
        operation: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: "Ada: Cobaltfinch approved." },
      });
      const atCeiling = envelope + " ".repeat(ceiling - Buffer.byteLength(envelope));
      assert.equal(Buffer.byteLength(atCeiling), ceiling);
      const accepted = await sendRaw(started.origin, "POST", "/api/ops", atCeiling);
      assert.equal(accepted.status, 200);
      assert.deepEqual(JSON.parse(accepted.body), { result: { meetingId: "meeting-1", outcome: "attached" } });

      // One byte over the wire ceiling, declared: refused before buffering.
      const declaredExcess = await sendRaw(started.origin, "POST", "/api/ops", "", { declaredLength: ceiling + 1 });
      assert.equal(declaredExcess.status, 413);
      assert.equal(declaredExcess.body, "The request body is too large.\n");

      // One byte over the wire ceiling, streamed and unterminated: refused as it crosses.
      const prefix = '{"operation":"attach_transcript","arguments":{"meetingId":"meeting-2","text":"';
      const remaining = ceiling + 1 - Buffer.byteLength(prefix);
      const filler = " ".repeat(65536);
      const streamedParts: string[] = [prefix];
      let left = remaining;
      while (left > 0) {
        const piece = filler.slice(0, Math.min(left, filler.length));
        streamedParts.push(piece);
        left -= piece.length;
      }
      const streamedExcess = await chunkedOps(started.origin, streamedParts, false);
      assert.equal(streamedExcess.status, 413);

      // An ordinary operation above the ordinary limit naming attach_transcript in its argument text is refused.
      const ordinary = JSON.stringify({ operation: "search_records", arguments: { query: "attach_transcript" } });
      const paddedOrdinary = " ".repeat(DEFAULT_MAX_BODY_BYTES + 1 - Buffer.byteLength(ordinary)) + ordinary;
      const refusedOrdinary = await sendRaw(started.origin, "POST", "/api/ops", paddedOrdinary);
      assert.equal(refusedOrdinary.status, 413);

      // Arguments-first ordinary order is also refused even though its prefix opens arguments.
      const argumentsFirst =
        '{"arguments":{"query":"attach_transcript ' +
        "q".repeat(DEFAULT_MAX_BODY_BYTES) +
        '"},"operation":"search_records"}';
      const refusedArgumentsFirst = await sendRaw(started.origin, "POST", "/api/ops", argumentsFirst);
      assert.equal(refusedArgumentsFirst.status, 413);

      // Whitespace-only prefix crossing the limit is refused immediately.
      const whitespace = " ".repeat(DEFAULT_MAX_BODY_BYTES + 1) + envelope;
      const refusedWhitespace = await chunkedOps(started.origin, [whitespace.slice(0, DEFAULT_MAX_BODY_BYTES + 1)], false);
      assert.equal(refusedWhitespace.status, 413);

      // Unterminated ordinary stream crossing the smaller limit stays 413.
      const unterminated = await chunkedOps(
        started.origin,
        [" ".repeat(DEFAULT_MAX_BODY_BYTES) + JSON.stringify({ operation: "list_clients", arguments: {} })],
        false,
      );
      assert.equal(unterminated.status, 413);
    });
  });
});

describe("operations: attach_transcript persistence", () => {
  it("survives stopping the web fixture, closing its store and reopening the temporary directory", async () => {
    const started = await startHarness();
    opened.push(started);
    const text = "Ada: Cobaltfinch approved.\n\nSam: noted.";
    try {
      await seed(started.store);
      await started.store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Review",
        date: "2026-12-21",
      });
      const outcome = await started.client.callTool({
        name: "attach_transcript",
        arguments: { meetingId: "meeting-1", text },
      });
      assert.notEqual(outcome.isError, true);
      assert.equal(singleText(outcome), JSON.stringify({ meetingId: "meeting-1", outcome: "attached" }));

      await started.stopWeb();
      await started.store.close();
      const reopened = await openStore(started.directory);
      try {
        const snapshot = reopened.snapshot();
        const transcript = (snapshot.transcripts ?? []).find((entry) => entry.meetingId === "meeting-1");
        assert.ok(transcript !== undefined);
        assert.equal(transcript.sources[0].originalText, text);
        assert.equal(snapshot.meetings.find((entry) => entry.id === "meeting-1")?.title, "Review");
      } finally {
        await reopened.close();
      }
    } finally {
      await started.close();
    }
  });
});
