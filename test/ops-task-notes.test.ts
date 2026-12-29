/**
 * The task-note operations of the loopback JSON endpoint over the real running
 * web application and the real MCP stdio bridge: `add_task_note({taskId,text})`
 * appends one dated note to a visible task's committed log and
 * `list_task_notes({taskId})` reads that complete log newest first.
 *
 * Each scenario starts its own fixture from `test/mcp-harness.ts` with an
 * independently controlled `storeNow` clock, so every stored timestamp and
 * activity event comes from the store's own commit. Refusals are compared with
 * the previous snapshot, workspace bytes and activity journal, and the direct
 * `runOperation` cases cover the synchronous read envelope, the guarded pending
 * write reply and the generic failure mapping.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { DEFAULT_MAX_BODY_BYTES } from "../src/server.ts";
import { MissingRecordError } from "../src/model.ts";
import type { Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return Buffer.from(JSON.stringify({ operation, arguments: args }));
}

interface RawReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendRaw(origin: string, method: string, path: string, body: string, contentType?: string): Promise<RawReply> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: url.host };
    if (method === "POST") {
      headers["content-type"] = contentType ?? "application/json";
      headers.origin = origin;
    }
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
    req.end(body);
  });
}

function postJson(origin: string, payload: unknown): Promise<RawReply> {
  return sendRaw(origin, "POST", "/api/ops", JSON.stringify(payload), "application/json");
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

async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

/** The committed workspace document: an independent view of what was saved. */
function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

async function withStoreClock(run: (started: McpHarness, clock: { at: (iso: string) => void }) => Promise<void>): Promise<void> {
  let now = new Date("2026-12-20T10:15:00.000Z");
  const started = await startHarness({ storeNow: () => now });
  opened.push(started);
  const clock = {
    at(iso: string): void {
      now = new Date(iso);
      assert.equal(now.toISOString(), iso, `the clock instant ${iso} is canonical UTC`);
    },
  };
  try {
    await run(started, clock);
  } finally {
    await started.close();
  }
}

/**
 * Seed North / Build / Launch, a visible `task-1` carrying the single stored
 * note `Drafted` at 2026-12-20T10:15:00.000Z, a Support engagement holding the
 * legacy done `task-2` saved with no notes property, and the next task id for a
 * separate visible done-task fixture.
 */
async function seed(started: McpHarness): Promise<void> {
  const store = started.store;
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createEngagement({ clientId: "client-1", name: "Support" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Send draft",
    owner: "Sam",
    dueDate: "2026-12-21",
  });
  await store.addTaskNote("task-1", "Drafted");
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-2",
    title: "Old work",
    status: "done",
  });
}

function taskRecord(started: McpHarness, id: string): Json {
  const task = started.store.snapshot().tasks.find((entry) => entry.id === id);
  assert.ok(task !== undefined, `the snapshot holds ${id}`);
  return task as unknown as Json;
}

function activityCount(started: McpHarness): number {
  return started.store.snapshot().activity?.length ?? 0;
}

function lastEvent(started: McpHarness): Json {
  const activity = started.store.snapshot().activity ?? [];
  const last = activity[activity.length - 1];
  assert.ok(last !== undefined, "the snapshot carries an activity event");
  return obj(last);
}

describe("operations: task notes discovery", () => {
  it("advertises 35 tools including both note operations with closed schemas and descriptions", async () => {
    await withStoreClock(async (started) => {
      const listed = await started.client.listTools();
      assert.equal(listed.tools.length, 35, "the catalogue advertises 35 tools");
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Property = { readonly type: string; readonly description: string };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };

      const add = byName.get("add_task_note");
      assert.ok(add !== undefined, "the tool list includes add_task_note");
      const addSchema = add.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(addSchema.properties), ["taskId", "text"]);
      assert.deepEqual([...addSchema.required], ["taskId", "text"]);
      assert.equal(addSchema.additionalProperties, false, "extra fields are refused");
      assert.equal(addSchema.properties.taskId.type, "string");
      assert.equal(addSchema.properties.text.type, "string");
      for (const word of ["list_open_tasks", "get_engagement", "get_project", "create_task", "server", "literally", "Unknown task"]) {
        assert.ok(JSON.stringify(add).includes(word), `add_task_note discovery names ${word}`);
      }

      const list = byName.get("list_task_notes");
      assert.ok(list !== undefined, "the tool list includes list_task_notes");
      const listSchema = list.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(listSchema.properties), ["taskId"]);
      assert.deepEqual([...listSchema.required], ["taskId"]);
      assert.equal(listSchema.additionalProperties, false);
      assert.equal(listSchema.properties.taskId.type, "string");
      for (const word of ["list_open_tasks", "get_engagement", "get_project", "create_task", "newest first", "notes", "Unknown task"]) {
        assert.ok(JSON.stringify(list).includes(word), `list_task_notes discovery names ${word}`);
      }
    });
  });
});

describe("operations: task notes D1 — append and retrieve through MCP", () => {
  it("adds Sent at 14:35 and lists newest first with the stored Drafted note", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started);
      const before = activityCount(started);
      const original = taskRecord(started, "task-1");
      assert.deepEqual(original["notes"], [{ text: "Drafted", at: "2026-12-20T10:15:00.000Z" }]);

      clock.at("2026-12-20T14:35:00.000Z");
      const added = await callJson(started, "add_task_note", { taskId: "task-1", text: "Sent" });
      assert.deepEqual(added, {
        taskId: "task-1",
        note: { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
      });

      // The committed snapshot and one edit event agree with the reply.
      assert.deepEqual(taskRecord(started, "task-1")["notes"], [
        { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
        { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
      ]);
      assert.equal(activityCount(started), before + 1, "one addition records one event");
      assert.equal(lastEvent(started)["action"], "edit");
      assert.equal(lastEvent(started)["targetKind"], "task");
      assert.equal(lastEvent(started)["targetId"], "task-1");
      const stored = taskRecord(started, "task-1");
      for (const field of ["title", "status", "owner", "dueDate", "priority", "context", "projectId"]) {
        assert.deepEqual(stored[field], original[field], `the addition keeps ${field}`);
      }

      const listed = await callJson(started, "list_task_notes", { taskId: "task-1" });
      assert.deepEqual(listed, {
        taskId: "task-1",
        notes: [
          { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
          { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
        ],
      });

      // Reading leaves the snapshot, journal and workspace bytes unchanged.
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      await callJson(started, "list_task_notes", { taskId: "task-1" });
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
    });
  });
});

describe("operations: task notes D2 — blank text refusal", () => {
  it("refuses whitespace-only text on HTTP and MCP and leaves the log and bytes unchanged", async () => {
    await withStoreClock(async (started) => {
      await seed(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const reply = await postJson(started.origin, {
        operation: "add_task_note",
        arguments: { taskId: "task-1", text: " \t\n" },
      });
      assert.equal(reply.status, 400);
      assert.deepEqual(JSON.parse(reply.body), { error: "Argument text must not be blank." });

      const text = await callError(started, "add_task_note", { taskId: "task-1", text: " \t\n" });
      assert.equal(text, "Argument text must not be blank.");

      for (const blank of ["", " \t\n", "   "]) {
        const refused = await postJson(started.origin, {
          operation: "add_task_note",
          arguments: { taskId: "task-1", text: blank },
        });
        assert.equal(refused.status, 400);
        assert.deepEqual(JSON.parse(refused.body), { error: "Argument text must not be blank." });
      }
      assert.deepEqual(taskRecord(started, "task-1")["notes"], [
        { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
      ]);
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the log and journal stay unchanged");
      assert.equal(committed(started), documentBefore, "the workspace bytes stay unchanged");
    });
  });
});

describe("operations: task notes D3 — legacy empty log and archive visibility", () => {
  it("answers an empty log for a visible done task and hides it after its engagement is archived", async () => {
    await withStoreClock(async (started) => {
      await seed(started);
      // The legacy done task carries no notes property at all.
      const legacy = taskRecord(started, "task-2");
      assert.equal("notes" in legacy, false, "the legacy done task has no notes key");
      assert.equal(legacy["status"], "done");

      const empty = await callJson(started, "list_task_notes", { taskId: "task-2" });
      assert.deepEqual(empty, { taskId: "task-2", notes: [] });
      assert.deepEqual(await callJson(started, "list_task_notes", { taskId: "task-1" }), {
        taskId: "task-1",
        notes: [{ text: "Drafted", at: "2026-12-20T10:15:00.000Z" }],
      });

      await started.store.setArchived("engagement", "engagement-2", true);
      const taskBefore = JSON.stringify(taskRecord(started, "task-2"));
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const listText = await callError(started, "list_task_notes", { taskId: "task-2" });
      assert.equal(listText, "Unknown task task-2.");
      const addText = await callError(started, "add_task_note", { taskId: "task-2", text: "Update" });
      assert.equal(addText, "Unknown task task-2.");

      const directList = await postJson(started.origin, {
        operation: "list_task_notes",
        arguments: { taskId: "task-2" },
      });
      assert.equal(directList.status, 404);
      assert.deepEqual(JSON.parse(directList.body), { error: "Unknown task task-2." });
      const directAdd = await postJson(started.origin, {
        operation: "add_task_note",
        arguments: { taskId: "task-2", text: "Update" },
      });
      assert.equal(directAdd.status, 404);
      assert.deepEqual(JSON.parse(directAdd.body), { error: "Unknown task task-2." });

      assert.equal(JSON.stringify(taskRecord(started, "task-2")), taskBefore, "the original record is unchanged");
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);

      // Restoring the ancestor reveals the same empty log again.
      await started.store.setArchived("engagement", "engagement-2", false);
      assert.deepEqual(await callJson(started, "list_task_notes", { taskId: "task-2" }), {
        taskId: "task-2",
        notes: [],
      });
    });
  });
});

describe("operations: task notes literal text and argument validation", () => {
  it("keeps multiline text and surrounding whitespace literally, and refuses missing, mistyped and unknown arguments", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const beforeCount = activityCount(started);

      const cases: Array<[Record<string, unknown>, number, string]> = [
        [{ taskId: "task-1" }, 400, "Missing argument: text."],
        [{ text: "Sent" }, 400, "Missing argument: taskId."],
        [{ taskId: "task-1", text: 7 }, 400, "Argument text must be a string."],
        [{ taskId: 7, text: "Sent" }, 400, "Argument taskId must be a string."],
        [{ taskId: "   ", text: "Sent" }, 400, "Argument taskId must not be blank."],
        [{ taskId: "task-1", text: "Sent", at: "2026-12-20T14:35:00.000Z" }, 400, "Unknown argument: at."],
        [{ taskId: "task-1", text: "Sent", archived: true }, 400, "Unknown argument: archived."],
        [{ taskId: "task-1", text: "Sent", id: "task-1" }, 400, "Unknown argument: id."],
      ];
      for (const [args, status, error] of cases) {
        const reply = await postJson(started.origin, { operation: "add_task_note", arguments: args });
        assert.equal(reply.status, status, JSON.stringify(args));
        assert.deepEqual(JSON.parse(reply.body), { error }, JSON.stringify(args));
      }
      const listCases: Array<[Record<string, unknown>, number, string]> = [
        [{}, 400, "Missing argument: taskId."],
        [{ taskId: 7 }, 400, "Argument taskId must be a string."],
        [{ taskId: "   " }, 400, "Argument taskId must not be blank."],
        [{ taskId: "task-1", at: "2026-12-20T14:35:00.000Z" }, 400, "Unknown argument: at."],
      ];
      for (const [args, status, error] of listCases) {
        const reply = await postJson(started.origin, { operation: "list_task_notes", arguments: args });
        assert.equal(reply.status, status, JSON.stringify(args));
        assert.deepEqual(JSON.parse(reply.body), { error }, JSON.stringify(args));
      }
      // Absent and exact-id mismatched targets both name the requested task.
      for (const [operation, args] of [
        ["add_task_note", { taskId: "task-9", text: "Sent" }],
        ["add_task_note", { taskId: "Task-1", text: "Sent" }],
        ["list_task_notes", { taskId: "task-9" }],
        ["list_task_notes", { taskId: "Task-1" }],
      ] as const) {
        const reply = await postJson(started.origin, { operation, arguments: args });
        assert.equal(reply.status, 404, `${operation} names the requested id`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown task ${(args as { taskId: string }).taskId}.` });
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the workspace bytes unchanged");
      assert.equal(activityCount(started), beforeCount, "every refusal records no event");

      // Literal multiline text with surrounding whitespace and CRLF is stored unchanged.
      const literal = "  Sent the draft.\r\n\tLine two with spaces  \n";
      clock.at("2026-12-20T14:35:00.000Z");
      const added = await callJson(started, "add_task_note", { taskId: "task-1", text: literal });
      assert.deepEqual(added, {
        taskId: "task-1",
        note: { text: literal, at: "2026-12-20T14:35:00.000Z" },
      });
      const [firstNote] = taskRecord(started, "task-1")["notes"] as unknown as readonly Json[];
      assert.equal(firstNote?.["text"], literal, "the literal text is stored unchanged");

      // A path-like string is stored as plain text.
      clock.at("2026-12-20T15:00:00.000Z");
      const pathLike = "/etc/passwd\n";
      const addedPath = await callJson(started, "add_task_note", { taskId: "task-1", text: pathLike });
      assert.deepEqual(addedPath, {
        taskId: "task-1",
        note: { text: pathLike, at: "2026-12-20T15:00:00.000Z" },
      });

      const listed = await callJson(started, "list_task_notes", { taskId: "task-1" });
      assert.deepEqual(listed, {
        taskId: "task-1",
        notes: [
          { text: pathLike, at: "2026-12-20T15:00:00.000Z" },
          { text: literal, at: "2026-12-20T14:35:00.000Z" },
          { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
        ],
      });
      assert.equal(activityCount(started), beforeCount + 2, "each addition records one edit event");
    });
  });
});

describe("operations: task notes archival visibility and visible done tasks", () => {
  it("hides a directly archived task and adds notes to a visible done task separately", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started);
      await started.store.setArchived("task", "task-1", true);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const hidden = await callError(started, "list_task_notes", { taskId: "task-1" });
      assert.equal(hidden, "Unknown task task-1.");
      const refused = await postJson(started.origin, {
        operation: "add_task_note",
        arguments: { taskId: "task-1", text: "Update" },
      });
      assert.equal(refused.status, 404);
      assert.deepEqual(JSON.parse(refused.body), { error: "Unknown task task-1." });
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
      await started.store.setArchived("task", "task-1", false);

      // A separate visible done task accepts a note and keeps its done status.
      await started.store.createTask({
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "Shipped",
        status: "done",
      });
      await started.store.addTaskNote("task-3", "Checked");
      const checkedAt = taskRecord(started, "task-3")["notes"] as unknown as readonly Json[];
      assert.equal(checkedAt.length, 1);
      const firstAt = checkedAt[0]["at"] as string;
      clock.at("2026-12-20T16:20:00.000Z");
      const added = await callJson(started, "add_task_note", { taskId: "task-3", text: "Update" });
      assert.deepEqual(added, {
        taskId: "task-3",
        note: { text: "Update", at: "2026-12-20T16:20:00.000Z" },
      });
      assert.equal(taskRecord(started, "task-3")["status"], "done");
      assert.deepEqual(await callJson(started, "list_task_notes", { taskId: "task-3" }), {
        taskId: "task-3",
        notes: [
          { text: "Update", at: "2026-12-20T16:20:00.000Z" },
          { text: "Checked", at: firstAt },
        ],
      });
    });
  });
});

describe("operations: task notes through runOperation directly", () => {
  it("returns the synchronous read envelope and guards the pending write reply", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started);
      const store = started.store;

      const read = runOperation(store, clock as unknown as () => Date, bytes("list_task_notes", { taskId: "task-1" }));
      assert.ok(!("then" in read), "the read reply is synchronous");
      assert.equal(read.status, 200);
      assert.deepEqual(JSON.parse(read.body), {
        result: {
          taskId: "task-1",
          notes: [{ text: "Drafted", at: "2026-12-20T10:15:00.000Z" }],
        },
      });
      const missing = runOperation(store, clock as unknown as () => Date, bytes("list_task_notes", { taskId: "task-9" }));
      assert.ok(!("then" in missing), "the refusal reply is synchronous");
      assert.equal(missing.status, 404);
      assert.deepEqual(JSON.parse(missing.body), { error: "Unknown task task-9." });

      clock.at("2026-12-20T14:35:00.000Z");
      const pending = runOperation(
        store,
        clock as unknown as () => Date,
        bytes("add_task_note", { taskId: "task-1", text: "Sent" }),
      );
      assert.throws(() => Reflect.get(pending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(pending, "body"), "the body is guarded until the write settles");
      const settled = await settle(pending);
      assert.equal(settled.status, 200);
      assert.deepEqual(JSON.parse(settled.body), {
        result: { taskId: "task-1", note: { text: "Sent", at: "2026-12-20T14:35:00.000Z" } },
      });

      // A refused write keeps its mapped 404 and a generic failure its 500.
      const missingStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "addTaskNote") {
            return () => Promise.reject(new MissingRecordError("task-1 is missing at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const notFound = await settle(
        runOperation(
          missingStore,
          clock as unknown as () => Date,
          bytes("add_task_note", { taskId: "task-1", text: "Sent" }),
        ),
      );
      assert.equal(notFound.status, 404);
      assert.deepEqual(JSON.parse(notFound.body), { error: "Not found." });
      assert.equal(notFound.body.includes("/tmp/secret"), false);

      const failingStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "addTaskNote") {
            return () => Promise.reject(new Error("boom at /tmp/secret"));
          }
          if (prop === "snapshot") {
            return () => {
              throw new Error("snapshot exploded at /tmp/secret");
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const failed = await settle(
        runOperation(
          failingStore,
          clock as unknown as () => Date,
          bytes("add_task_note", { taskId: "task-1", text: "Sent" }),
        ),
      );
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: "An unexpected error occurred." });
      assert.equal(failed.body.includes("/tmp/secret"), false);

      const failedRead = runOperation(
        failingStore,
        clock as unknown as () => Date,
        bytes("list_task_notes", { taskId: "task-1" }),
      );
      assert.ok(!("then" in failedRead), "the failed read reply is synchronous");
      assert.equal(failedRead.status, 500);
      assert.deepEqual(JSON.parse(failedRead.body), { error: "An unexpected error occurred." });
    });
  });

  it("keeps the ordinary 16384-byte request boundary for add_task_note", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started);
      assert.equal(DEFAULT_MAX_BODY_BYTES, 16384, "the ordinary request limit is unchanged");
      const base = JSON.stringify({ operation: "add_task_note", arguments: { taskId: "task-1", text: "" } });
      const pad = DEFAULT_MAX_BODY_BYTES - Buffer.byteLength(base);
      const exactBody = JSON.stringify({
        operation: "add_task_note",
        arguments: { taskId: "task-1", text: "x".repeat(pad) },
      });
      assert.equal(Buffer.byteLength(exactBody), DEFAULT_MAX_BODY_BYTES);
      clock.at("2026-12-20T14:35:00.000Z");
      const accepted = await sendRaw(started.origin, "POST", "/api/ops", exactBody, "application/json");
      assert.equal(accepted.status, 200, "an ordinary request at the limit is accepted");
      assert.equal(obj(JSON.parse(accepted.body))["result"] !== undefined, true);

      const excess = exactBody.replace("x".repeat(pad), "x".repeat(pad + 1));
      assert.equal(Buffer.byteLength(excess), DEFAULT_MAX_BODY_BYTES + 1);
      const refused = await sendRaw(started.origin, "POST", "/api/ops", excess, "application/json");
      assert.equal(refused.status, 413, "one byte over the ordinary limit is refused");
    });
  });
});
