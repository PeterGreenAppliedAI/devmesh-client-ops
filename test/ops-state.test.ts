/**
 * The two status operations of the loopback JSON endpoint over the real
 * running web application: `set_task_status({taskId,status})` and
 * `set_work_item_state({itemId,state})`.
 *
 * Each scenario starts its own fixture from `test/mcp-harness.ts`: a temporary
 * on-disk store, the real loopback route table and the SDK client connected to
 * the child stdio bridge. North / Build / Launch and the D1 records are seeded
 * through the owned store so the ids follow that workspace's creation order.
 * The MCP result is compared with the committed snapshot and the activity
 * journal, refusals are practised through `POST /api/ops` directly, and the
 * web form's own correction wording is compared with the JSON and MCP ones.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import type { Store } from "../src/store.ts";
import { MissingRecordError } from "../src/model.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { readForm } from "./form-page.ts";
import { readRecord } from "./record-page.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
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

function getHtml(origin: string, path: string): Promise<string> {
  return sendRaw(origin, "GET", path, "").then((reply) => reply.body);
}

function postForm(origin: string, path: string, form: Record<string, string>): Promise<RawReply> {
  return sendRaw(origin, "POST", path, new URLSearchParams(form).toString(), "application/x-www-form-urlencoded");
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
function committed(harness: McpHarness): string {
  return readFileSync(join(harness.directory, "workspace.json"), "utf8");
}

/** Seed North / Build / Launch and the D1 task and item through the owned store. */
async function seedNorth(started: McpHarness): Promise<void> {
  const store = started.store;
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Send draft",
    owner: "Sam",
    dueDate: "2026-12-21",
  });
  await store.createItem({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    kind: "question",
    title: "Choose date",
  });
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

/** A local clock on the named day at midday, for one store fixture a test owns. */
function localMidday(year: number, month: number, day: number): () => Date {
  const at = new Date(year, month - 1, day, 12, 0, 0, 0);
  return () => at;
}

/** Open one fixture whose store clock is pinned to the named local day. */
async function withStoreClock(
  year: number,
  month: number,
  day: number,
  run: (started: McpHarness) => Promise<void>,
): Promise<void> {
  const started = await startHarness({ storeNow: localMidday(year, month, day) });
  opened.push(started);
  try {
    await run(started);
  } finally {
    await started.close();
  }
}

/** The last activity event of the snapshot. */
function lastEvent(store: Store): Json {
  const activity = store.snapshot().activity ?? [];
  const last = activity[activity.length - 1];
  assert.ok(last !== undefined, "the snapshot carries an activity event");
  return obj(last);
}

describe("operations: state discovery", () => {
  it("advertises set_task_status and set_work_item_state with closed two-field schemas", async () => {
    await withHarness(async (started) => {
      const listed = await started.client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Property = { readonly type: string; readonly description: string };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const tool = byName.get("set_task_status");
      assert.ok(tool !== undefined, "the tool list includes set_task_status");
      const schema = tool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(schema.properties), ["taskId", "status"]);
      assert.deepEqual([...schema.required], ["taskId", "status"]);
      assert.equal(schema.additionalProperties, false, "extra fields are refused");
      assert.equal(schema.properties.taskId.type, "string");
      assert.equal(schema.properties.status.type, "string");
      assert.equal("choices" in schema.properties.status, false, "the store validates supplied status strings");
      const taskText = JSON.stringify(tool);
      for (const word of ["open", "in_progress", "waiting", "done", "In progress", "reopen", "Choose a valid status"]) {
        assert.ok(taskText.includes(word), `set_task_status discovery names ${word}`);
      }
      assert.equal("title" in schema.properties, false, "no title edit rides along");
      assert.equal("clearProject" in schema.properties, false, "no project edit rides along");

      const itemTool = byName.get("set_work_item_state");
      assert.ok(itemTool !== undefined, "the tool list includes set_work_item_state");
      const itemSchema = itemTool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(itemSchema.properties), ["itemId", "state"]);
      assert.deepEqual([...itemSchema.required], ["itemId", "state"]);
      assert.equal(itemSchema.additionalProperties, false);
      assert.equal(itemSchema.properties.itemId.type, "string");
      assert.equal(itemSchema.properties.state.type, "string");
      assert.equal("choices" in itemSchema.properties.state, false);
      const itemText = JSON.stringify(itemTool);
      for (const word of ["open", "closed", "reopen", "Choose a valid state"]) {
        assert.ok(itemText.includes(word), `set_work_item_state discovery names ${word}`);
      }
      assert.equal("title" in itemSchema.properties, false);
    });
  });
});

describe("operations: state D1 — task transitions and work-item state", () => {
  it("changes status and state through the store, retaining every other field and recording one edit per change", async () => {
    await withHarness(async (started) => {
      await seedNorth(started);
      const beforeActivity = started.store.snapshot().activity?.length ?? 0;

      const inProgress = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "in_progress" }))["task"]);
      assert.equal(inProgress["id"], "task-1");
      assert.equal(inProgress["status"], "in_progress");
      assert.equal(inProgress["title"], "Send draft");
      assert.equal(inProgress["owner"], "Sam");
      assert.equal(inProgress["dueDate"], "2026-12-21");
      assert.equal(inProgress["priority"], "normal");
      assert.equal(inProgress["context"], "");
      assert.equal(inProgress["projectId"], "project-1");
      assert.deepEqual(inProgress["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      assert.equal(lastEvent(started.store)["action"], "edit");
      assert.equal(lastEvent(started.store)["targetKind"], "task");
      assert.equal(lastEvent(started.store)["targetId"], "task-1");
      assert.equal(started.store.snapshot().activity?.length, beforeActivity + 1);

      const waiting = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "waiting" }))["task"]);
      assert.equal(waiting["status"], "waiting");
      assert.equal(waiting["title"], "Send draft");
      assert.equal(waiting["owner"], "Sam");
      assert.equal(waiting["dueDate"], "2026-12-21");
      assert.equal(started.store.snapshot().activity?.length, beforeActivity + 2);

      const done = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "done" }))["task"]);
      assert.equal(done["status"], "done");
      assert.equal(done["title"], "Send draft");
      assert.equal(done["owner"], "Sam");
      assert.equal(done["dueDate"], "2026-12-21");
      assert.deepEqual(done["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      assert.equal(started.store.snapshot().activity?.length, beforeActivity + 3);

      // Repeating the same status is a same-value edit: the record and journal stay as they are.
      const repeated = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "done" }))["task"]);
      assert.equal(repeated["status"], "done");
      assert.equal(started.store.snapshot().activity?.length, beforeActivity + 3, "a same-value edit records no event");

      // Reopening a done task is accepted.
      const reopened = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "open" }))["task"]);
      assert.equal(reopened["status"], "open");
      assert.equal(reopened["title"], "Send draft");
      assert.equal(reopened["owner"], "Sam");
      assert.equal(reopened["dueDate"], "2026-12-21");
      assert.equal(started.store.snapshot().activity?.length, beforeActivity + 4);

      // Back to done so the title-carrying refusal below leaves Send draft done.
      await callJson(started, "set_task_status", { taskId: "task-1", status: "done" });
      const storedDone = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(storedDone !== undefined);
      assert.equal(storedDone.status, "done");
      assert.equal(storedDone.title, "Send draft");
      assert.equal(storedDone.owner, "Sam");
      assert.equal(storedDone.dueDate, "2026-12-21");

      const journalBefore = JSON.stringify(started.store.snapshot().activity);
      const documentBefore = committed(started);
      const withTitle = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: "open", title: "Replace" },
      });
      assert.equal(withTitle.status, 400);
      assert.deepEqual(JSON.parse(withTitle.body), { error: "Unknown argument: title." });
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.status, "done", "Send draft stays done");
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.title, "Send draft");
      assert.equal(JSON.stringify(started.store.snapshot().activity), journalBefore);
      assert.equal(committed(started), documentBefore);

      // The work-item state moves both ways, retaining its title, kind and placement.
      const closed = obj((await callJson(started, "set_work_item_state", { itemId: "item-1", state: "closed" }))["item"]);
      assert.equal(closed["id"], "item-1");
      assert.equal(closed["state"], "closed");
      assert.equal(closed["title"], "Choose date");
      assert.equal(closed["kind"], "question");
      assert.equal(closed["context"], "");
      assert.equal(closed["projectId"], "project-1");
      assert.deepEqual(closed["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      assert.equal(lastEvent(started.store)["action"], "edit");
      assert.equal(lastEvent(started.store)["targetKind"], "item");
      assert.equal(lastEvent(started.store)["targetId"], "item-1");
      const opened = obj((await callJson(started, "set_work_item_state", { itemId: "item-1", state: "open" }))["item"]);
      assert.equal(opened["state"], "open");
      assert.equal(opened["title"], "Choose date");
      assert.equal(opened["kind"], "question");
      assert.equal(started.store.snapshot().items.find((entry) => entry.id === "item-1")?.state, "open");

      // A projectless task keeps its absent optional link across a status edit.
      await started.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Plan" });
      const projectless = obj((await callJson(started, "set_task_status", { taskId: "task-2", status: "waiting" }))["task"]);
      assert.equal("projectId" in projectless, false, "a projectless task keeps no projectId field");
      assert.equal(obj(projectless["scope"])["project"], null);
      const storedProjectless = started.store.snapshot().tasks.find((entry) => entry.id === "task-2");
      assert.ok(storedProjectless !== undefined);
      assert.equal("projectId" in storedProjectless, false);
      assert.equal(storedProjectless.status, "waiting");

      // The served detail pages read the new status and state.
      const taskPage = readRecord(await getHtml(started.origin, "/tasks/task-1"));
      assert.equal(taskPage.title(), "Send draft");
      assert.equal(taskPage.fact("Status").text, "Done");
      assert.equal(taskPage.fact("Owner").text, "Sam");
      const itemPage = readRecord(await getHtml(started.origin, "/items/item-1"));
      assert.equal(itemPage.title(), "Choose date");
      assert.equal(itemPage.fact("State").text, "Open");
    });
  });
});

describe("operations: state refusals — extra fields, bad arguments and hidden targets", () => {
  it("refuses unsupported fields individually and leaves the snapshot and activity unchanged", async () => {
    await withHarness(async (started) => {
      await seedNorth(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      for (const [field, value] of [
        ["title", "Replace"],
        ["clientId", "client-1"],
        ["engagementId", "engagement-1"],
        ["projectId", "project-1"],
        ["owner", "Ada"],
        ["context", "x"],
        ["archived", true],
        ["clearProject", true],
      ] as const) {
        const reply = await postJson(started.origin, {
          operation: "set_task_status",
          arguments: { taskId: "task-1", status: "waiting", [field]: value },
        });
        assert.equal(reply.status, 400, `${field} is refused`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }
      for (const [field, value] of [
        ["title", "Replace"],
        ["kind", "decision"],
        ["projectId", "project-1"],
        ["clearProject", true],
      ] as const) {
        const reply = await postJson(started.origin, {
          operation: "set_work_item_state",
          arguments: { itemId: "item-1", state: "closed", [field]: value },
        });
        assert.equal(reply.status, 400, `${field} is refused on set_work_item_state`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }

      const missingStatus = await postJson(started.origin, { operation: "set_task_status", arguments: { taskId: "task-1" } });
      assert.equal(missingStatus.status, 400);
      assert.deepEqual(JSON.parse(missingStatus.body), { error: "Missing argument: status." });
      const missingTask = await postJson(started.origin, { operation: "set_task_status", arguments: { status: "done" } });
      assert.equal(missingTask.status, 400);
      assert.deepEqual(JSON.parse(missingTask.body), { error: "Missing argument: taskId." });
      const nonString = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: 7 },
      });
      assert.equal(nonString.status, 400);
      assert.deepEqual(JSON.parse(nonString.body), { error: "Argument status must be a string." });
      const blankId = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "   ", status: "done" },
      });
      assert.equal(blankId.status, 400);
      assert.deepEqual(JSON.parse(blankId.body), { error: "Argument taskId must not be blank." });
      const blankItem = await postJson(started.origin, {
        operation: "set_work_item_state",
        arguments: { itemId: "  ", state: "closed" },
      });
      assert.equal(blankItem.status, 400);
      assert.deepEqual(JSON.parse(blankItem.body), { error: "Argument itemId must not be blank." });

      // An exact-id mismatch names the requested task or work item.
      const unknownTask = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-9", status: "done" },
      });
      assert.equal(unknownTask.status, 404);
      assert.deepEqual(JSON.parse(unknownTask.body), { error: "Unknown task task-9." });
      const exactMismatch = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "Task-1", status: "done" },
      });
      assert.equal(exactMismatch.status, 404);
      assert.deepEqual(JSON.parse(exactMismatch.body), { error: "Unknown task Task-1." });
      const unknownItem = await postJson(started.origin, {
        operation: "set_work_item_state",
        arguments: { itemId: "item-9", state: "closed" },
      });
      assert.equal(unknownItem.status, 404);
      assert.deepEqual(JSON.parse(unknownItem.body), { error: "Unknown work item item-9." });

      // Unsupported destructive and generic names stay unknown operations.
      for (const name of ["delete_task", "archive_task", "unarchive_task", "update_task", "edit_task", "archive", "unarchive"]) {
        const reply = await postJson(started.origin, {
          operation: name,
          arguments: { taskId: "task-1", status: "done", archived: true },
        });
        assert.equal(reply.status, 400, `${name} is unknown`);
        assert.deepEqual(JSON.parse(reply.body), { error: "Unknown operation." });
      }

      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the committed document unchanged");
      assert.equal(started.store.snapshot().activity?.length, (JSON.parse(before) as { activity: Json[] }).activity.length);
    });
  });

  it("treats a directly archived task and an archived ancestor as unknown, and keeps the generic fallback", async () => {
    await withHarness(async (started) => {
      await seedNorth(started);

      await started.store.setArchived("task", "task-1", true);
      const direct = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: "done" },
      });
      assert.equal(direct.status, 404);
      assert.deepEqual(JSON.parse(direct.body), { error: "Unknown task task-1." });
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.status, "open");

      await started.store.setArchived("task", "task-1", false);
      await started.store.setArchived("project", "project-1", true);
      const inherited = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: "done" },
      });
      assert.equal(inherited.status, 404);
      assert.deepEqual(JSON.parse(inherited.body), { error: "Unknown task task-1." });
      const hiddenItem = await postJson(started.origin, {
        operation: "set_work_item_state",
        arguments: { itemId: "item-1", state: "closed" },
      });
      assert.equal(hiddenItem.status, 404);
      assert.deepEqual(JSON.parse(hiddenItem.body), { error: "Unknown work item item-1." });
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.status, "open");
      assert.equal(started.store.snapshot().items.find((entry) => entry.id === "item-1")?.state, "open");

      await started.store.setArchived("project", "project-1", false);

      // Any other missing-record failure keeps the generic not-found reason.
      const failing = new Proxy(started.store, {
        get(target, prop, receiver) {
          if (prop === "updateTask") {
            return () => Promise.reject(new MissingRecordError("task-1 is missing at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const pending = runOperation(
        failing,
        () => new Date(),
        Buffer.from(JSON.stringify({ operation: "set_task_status", arguments: { taskId: "task-1", status: "done" } })),
      );
      assert.throws(() => Reflect.get(pending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(pending, "body"), "the body is guarded until the write settles");
      const settled = await settle(pending);
      assert.equal(settled.status, 404);
      assert.deepEqual(JSON.parse(settled.body), { error: "Not found." });
      assert.equal(settled.body.includes("/tmp/secret"), false);
    });
  });
});

describe("operations: state D2 — form, JSON and MCP parity on invalid enum values", () => {
  it("answers Choose a valid status for status=active on the form, JSON and MCP, then accepts waiting", async () => {
    await withHarness(async (started) => {
      await seedNorth(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      // The served edit form, changed to an unoffered status, is refused with the form's own wording.
      const edit = await getHtml(started.origin, "/tasks/task-1/edit");
      const form = readForm(edit).values;
      const formReply = await postForm(started.origin, "/tasks/task-1/edit", { ...form, status: "active" });
      assert.equal(formReply.status, 400);
      assert.equal(readForm(formReply.body).message("status"), "Choose a valid status");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the refused form leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the refused form leaves the committed document unchanged");

      // The JSON endpoint answers the same wording with HTTP 400.
      const jsonReply = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: "active" },
      });
      assert.equal(jsonReply.status, 400);
      assert.deepEqual(JSON.parse(jsonReply.body), { error: "Choose a valid status" });

      // The MCP bridge returns that reason as an isError result.
      const text = await callError(started, "set_task_status", { taskId: "task-1", status: "active" });
      assert.equal(text, "Choose a valid status");

      // The stored task stays open and the journal is untouched after each refusal.
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.equal(stored.status, "open");
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);

      // A valid change in the same session succeeds.
      const waiting = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "waiting" }))["task"]);
      assert.equal(waiting["status"], "waiting");
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.status, "waiting");
      const waitingPage = readRecord(await getHtml(started.origin, "/tasks/task-1"));
      assert.equal(waitingPage.fact("Status").text, "Waiting");

      // An invalid work-item state is refused the same way on all three surfaces.
      const beforeItem = JSON.stringify(started.store.snapshot());
      const itemEdit = await getHtml(started.origin, "/items/item-1/edit");
      const itemForm = readForm(itemEdit).values;
      const itemFormReply = await postForm(started.origin, "/items/item-1/edit", { ...itemForm, state: "archived" });
      assert.equal(itemFormReply.status, 400);
      assert.equal(readForm(itemFormReply.body).message("state"), "Choose a valid state");
      const itemJsonReply = await postJson(started.origin, {
        operation: "set_work_item_state",
        arguments: { itemId: "item-1", state: "archived" },
      });
      assert.equal(itemJsonReply.status, 400);
      assert.deepEqual(JSON.parse(itemJsonReply.body), { error: "Choose a valid state" });
      const itemText = await callError(started, "set_work_item_state", { itemId: "item-1", state: "archived" });
      assert.equal(itemText, "Choose a valid state");
      assert.equal(JSON.stringify(started.store.snapshot()), beforeItem, "the refused state edits leave everything unchanged");
      assert.equal(started.store.snapshot().items.find((entry) => entry.id === "item-1")?.state, "open");

      const closed = obj((await callJson(started, "set_work_item_state", { itemId: "item-1", state: "closed" }))["item"]);
      assert.equal(closed["state"], "closed");
      const itemPage = readRecord(await getHtml(started.origin, "/items/item-1"));
      assert.equal(itemPage.fact("State").text, "Closed");
    });
  });
});

describe("operations: finished dates on the state operations", () => {
  it("stamps the web edit of an open task to Done on 17 December and keeps that date on a title edit on 18 December", async () => {
    let day = new Date(2026, 11, 17, 12, 0, 0, 0);
    const started = await startHarness({
      now: () => day,
      storeNow: () => day,
    });
    opened.push(started);
    try {
      await seedNorth(started);
      // The web edit form submits the task to Done, and the store stamps the day.
      const form = readForm(await getHtml(started.origin, "/tasks/task-1/edit")).values;
      const reply = await postForm(started.origin, "/tasks/task-1/edit", { ...form, status: "done" });
      assert.equal(reply.status, 303, "the form answers a redirect after saving");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.equal(stored.status, "done");
      assert.equal(stored.finishedOn, "2026-12-17");

      // A title edit the next day retains the 17 December date.
      day = new Date(2026, 11, 18, 12, 0, 0, 0);
      const renamed = await started.store.updateTask("task-1", { title: "Send the draft" });
      assert.equal(renamed.status, "done");
      assert.equal(renamed.finishedOn, "2026-12-17");
      assert.equal(
        started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.finishedOn,
        "2026-12-17",
      );
    } finally {
      await started.close();
    }
  });

  it("returns the local completion day from the JSON and MCP transitions, removes it on reopening and restamps on refinishing", async () => {
    await withStoreClock(2026, 12, 18, async (started) => {
      await seedNorth(started);
      const store = started.store;
      await store.updateTask("task-1", { status: "waiting" });

      // The JSON endpoint stamps the day the store commit read.
      const doneReply = await postJson(started.origin, {
        operation: "set_task_status",
        arguments: { taskId: "task-1", status: "done" },
      });
      assert.equal(doneReply.status, 200);
      const doneTask = obj(obj(JSON.parse(doneReply.body))["result"]);
      const task = obj(doneTask["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["status"], "done");
      assert.equal(task["finishedOn"], "2026-12-18");
      assert.equal(task["title"], "Send draft");
      assert.equal(task["owner"], "Sam");
      assert.equal(task["dueDate"], "2026-12-21");
      assert.equal(store.snapshot().tasks.find((entry) => entry.id === "task-1")?.finishedOn, "2026-12-18");

      // The MCP bridge forwards the same projection to the desktop client.
      const closedItem = obj((await callJson(started, "set_work_item_state", { itemId: "item-1", state: "closed" }))["item"]);
      assert.deepEqual(closedItem, {
        id: "item-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        kind: "question",
        title: "Choose date",
        context: "",
        state: "closed",
        finishedOn: "2026-12-18",
        scope: {
          client: { id: "client-1", name: "North" },
          engagement: { id: "engagement-1", name: "Build" },
          project: { id: "project-1", name: "Launch" },
        },
      });
      assert.equal(store.snapshot().items.find((entry) => entry.id === "item-1")?.finishedOn, "2026-12-18");

      // Reopening through JSON omits the property from the returned record and the snapshot.
      const reopenedReply = await postJson(started.origin, {
        operation: "set_work_item_state",
        arguments: { itemId: "item-1", state: "open" },
      });
      assert.equal(reopenedReply.status, 200);
      const reopenedItem = obj(obj(JSON.parse(reopenedReply.body))["result"]);
      assert.equal("finishedOn" in obj(reopenedItem["item"]), false);
      assert.equal("finishedOn" in (store.snapshot().items.find((entry) => entry.id === "item-1") ?? {}), false);

      // Moving the done task back to waiting drops the date as well.
      const waiting = obj((await callJson(started, "set_task_status", { taskId: "task-1", status: "waiting" }))["task"]);
      assert.equal("finishedOn" in waiting, false);
      assert.equal("finishedOn" in (store.snapshot().tasks.find((entry) => entry.id === "task-1") ?? {}), false);
    });
  });

  it("refuses a caller-supplied finishedOn argument on both operations without changing the snapshot", async () => {
    await withStoreClock(2026, 12, 18, async (started) => {
      await seedNorth(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      for (const [operation, args] of [
        ["set_task_status", { taskId: "task-1", status: "done", finishedOn: "2026-12-18" }],
        ["set_work_item_state", { itemId: "item-1", state: "closed", finishedOn: "2026-12-18" }],
      ] as const) {
        const reply = await postJson(started.origin, { operation, arguments: args });
        assert.equal(reply.status, 400, `${operation} refuses finishedOn`);
        assert.deepEqual(JSON.parse(reply.body), { error: "Unknown argument: finishedOn." });
      }
      const text = await callError(started, "set_task_status", {
        taskId: "task-1",
        status: "done",
        finishedOn: "2026-12-18",
      });
      assert.match(text, /finishedOn/);
      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the committed document unchanged");
    });
  });
});
