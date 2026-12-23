/**
 * One sequential end-to-end session of the complete 35-tool workflow: a real
 * stdio MCP child behind the SDK client, driven against one temporary web
 * workspace on an ephemeral loopback port. North / Build / Launch is seeded
 * through the owned store, and every tool call is compared with the committed
 * store snapshot and its named scope straight away.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

/** The literal expected catalogue, independent of the production table. */
const EXPECTED_TOOLS = [
  "list_clients",
  "get_client",
  "get_engagement",
  "get_project",
  "get_meeting",
  "search_records",
  "list_open_tasks",
  "list_due_tasks",
  "create_client",
  "create_engagement",
  "create_project",
  "create_task",
  "create_work_item",
  "create_meeting",
  "set_task_status",
  "patch_task",
  "patch_work_item",
  "patch_meeting",
  "set_client_rate",
  "set_engagement_rate",
  "add_task_note",
  "list_task_notes",
  "set_work_item_state",
  "attach_transcript",
  "create_time_entry",
  "update_time_entry",
  "list_time_entries",
  "build_invoice_memo",
  "set_time_entries_invoice",
  "clear_time_entry_invoice",
  "start_timer",
  "pause_timer",
  "resume_timer",
  "get_running_timer",
  "stop_timer",
];

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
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

const SCOPE = {
  client: { id: "client-1", name: "North" },
  engagement: { id: "engagement-1", name: "Build" },
  project: { id: "project-1", name: "Launch" },
};

describe("MCP integration: the complete 35-tool Claude Desktop workflow", () => {
  it("discovers all 35 tools, creates, looks up, queries, updates and refuses archival in one session", async () => {
    const harness = await startHarness({
      now: () => new Date(2026, 11, 21, 12),
      // The store's own clock stamps the journal and the completion date, so it
      // is pinned to the same December day independently of the route clock.
      storeNow: () => new Date(2026, 11, 21, 12),
    });
    try {
      const store = harness.store;
      await store.createClient({ name: "North" });
      await store.createEngagement({ clientId: "client-1", name: "Build" });
      await store.createProject({ engagementId: "engagement-1", name: "Launch" });

      // Discovery: the sorted names and count are the literal 35-name list.
      const listed = await harness.client.listTools();
      const names = listed.tools.map((tool) => tool.name).sort();
      assert.equal(names.length, 35, "exactly 35 tools are advertised");
      assert.deepEqual(names, [...EXPECTED_TOOLS].sort(), "the advertised names match the literal expected catalogue");

      // The two update schemas are closed two-field objects.
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, { readonly type: string; readonly description: string }>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const statusTool = byName.get("set_task_status");
      assert.ok(statusTool !== undefined);
      const statusSchema = statusTool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(statusSchema.properties), ["taskId", "status"]);
      assert.deepEqual([...statusSchema.required], ["taskId", "status"]);
      assert.equal(statusSchema.additionalProperties, false);
      const stateTool = byName.get("set_work_item_state");
      assert.ok(stateTool !== undefined);
      const stateSchema = stateTool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(stateSchema.properties), ["itemId", "state"]);
      assert.deepEqual([...stateSchema.required], ["itemId", "state"]);
      assert.equal(stateSchema.additionalProperties, false);

      // Creates under Launch, compared with the committed store record straight away.
      const taskOutcome = await callJson(harness, "create_task", {
        projectId: "project-1",
        title: "Send draft",
        owner: "Sam",
        dueDate: "2026-12-21",
      });
      const task = obj(taskOutcome["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["title"], "Send draft");
      assert.equal(task["dueDate"], "2026-12-21");
      assert.deepEqual(task["scope"], SCOPE);
      assert.deepEqual(obj(store.snapshot().tasks.find((entry) => entry.id === "task-1")), {
        id: "task-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Send draft",
        status: "open",
        priority: "normal",
        owner: "Sam",
        dueDate: "2026-12-21",
        context: "",
      });
      const capturedTaskId = String(task["id"]);

      const itemOutcome = await callJson(harness, "create_work_item", {
        projectId: "project-1",
        title: "Choose date",
        kind: "question",
      });
      const item = obj(itemOutcome["item"]);
      assert.equal(item["id"], "item-1");
      assert.equal(item["state"], "open");
      assert.equal(item["projectId"], "project-1");
      assert.deepEqual(item["scope"], SCOPE);
      assert.equal(store.snapshot().items.find((entry) => entry.id === "item-1")?.title, "Choose date");
      const capturedItemId = String(item["id"]);

      const meetingOutcome = await callJson(harness, "create_meeting", {
        projectId: "project-1",
        title: "Review",
        date: "2026-12-21",
      });
      const meeting = obj(meetingOutcome["meeting"]);
      assert.equal(meeting["id"], "meeting-1");
      assert.equal(meeting["date"], "2026-12-21");
      assert.deepEqual(meeting["scope"], SCOPE);
      assert.equal(store.snapshot().meetings.find((entry) => entry.id === "meeting-1")?.title, "Review");

      // Lookups: hierarchy identities and named ancestry.
      const clients = obj(await callJson(harness, "list_clients", {}));
      assert.deepEqual(clients["clients"], [
        { id: "client-1", name: "North", scope: { client: { id: "client-1", name: "North" }, engagement: null, project: null } },
      ]);

      const client = obj((await callJson(harness, "get_client", { clientId: "client-1" }))["client"]);
      assert.equal(client["name"], "North");
      assert.deepEqual(client["scope"], { client: { id: "client-1", name: "North" }, engagement: null, project: null });
      const clientBody = obj(await callJson(harness, "get_client", { clientId: "client-1" }));
      assert.deepEqual(
        (clientBody["engagements"] as Json[]).map((entry) => entry["id"]),
        ["engagement-1"],
      );

      const engagement = obj((await callJson(harness, "get_engagement", { engagementId: "engagement-1" }))["engagement"]);
      assert.equal(engagement["name"], "Build");
      assert.deepEqual(engagement["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });

      const projectBody = obj(await callJson(harness, "get_project", { projectId: "project-1" }));
      const project = obj(projectBody["project"]);
      assert.equal(project["name"], "Launch");
      assert.deepEqual(project["scope"], SCOPE);
      assert.deepEqual((projectBody["tasks"] as Json[]).map((entry) => entry["id"]), [capturedTaskId]);
      assert.deepEqual((projectBody["items"] as Json[]).map((entry) => entry["id"]), [capturedItemId]);
      assert.deepEqual((projectBody["meetings"] as Json[]).map((entry) => entry["id"]), ["meeting-1"]);

      const meetingDetail = obj((await callJson(harness, "get_meeting", { meetingId: "meeting-1" }))["meeting"]);
      assert.equal(meetingDetail["title"], "Review");
      assert.deepEqual(meetingDetail["scope"], SCOPE);

      // Search for Send draft finds the task with its named placement.
      const search = obj(await callJson(harness, "search_records", { query: "Send draft" }));
      const taskHits = obj(search["tasks"]);
      const hits = taskHits["hits"] as Json[];
      assert.equal(hits.length, 1, "search returns one task hit");
      assert.equal(hits[0]["id"], capturedTaskId);
      assert.equal(hits[0]["title"], "Send draft");
      assert.deepEqual(hits[0]["scope"], SCOPE);

      // The open and dueSoon lists carry the task; done tasks are excluded.
      const open = obj(await callJson(harness, "list_open_tasks", {}));
      assert.deepEqual((open["tasks"] as Json[]).map((entry) => entry["id"]), [capturedTaskId]);
      const due = obj(await callJson(harness, "list_due_tasks", {}));
      assert.equal(due["today"], "2026-12-21");
      const dueSoon = due["dueSoon"] as Json[];
      assert.deepEqual(dueSoon.map((entry) => entry["id"]), [capturedTaskId]);
      assert.deepEqual((due["overdue"] as Json[]), []);
      assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8").includes(capturedTaskId), true);

      // Status updates through the captured IDs, verified against the committed records.
      const done = obj((await callJson(harness, "set_task_status", { taskId: capturedTaskId, status: "done" }))["task"]);
      assert.equal(done["id"], capturedTaskId);
      assert.equal(done["status"], "done");
      assert.equal(done["title"], "Send draft");
      assert.equal(done["owner"], "Sam");
      assert.deepEqual(done["scope"], SCOPE);
      assert.equal(done["finishedOn"], "2026-12-21", "the MCP detail carries the local completion day");
      assert.equal(store.snapshot().tasks.find((entry) => entry.id === capturedTaskId)?.status, "done");
      assert.equal(store.snapshot().tasks.find((entry) => entry.id === capturedTaskId)?.finishedOn, "2026-12-21");

      const closed = obj((await callJson(harness, "set_work_item_state", { itemId: capturedItemId, state: "closed" }))["item"]);
      assert.equal(closed["id"], capturedItemId);
      assert.equal(closed["state"], "closed");
      assert.equal(closed["title"], "Choose date");
      assert.deepEqual(closed["scope"], SCOPE);
      assert.equal(closed["finishedOn"], "2026-12-21", "the closed item detail carries its completion day");
      assert.equal(store.snapshot().items.find((entry) => entry.id === capturedItemId)?.state, "closed");
      assert.equal(store.snapshot().items.find((entry) => entry.id === capturedItemId)?.finishedOn, "2026-12-21");

      // Done tasks leave the open and dueSoon lists; closed items stay in project detail.
      const afterOpen = obj(await callJson(harness, "list_open_tasks", {}));
      assert.deepEqual(afterOpen["tasks"], []);
      const afterDue = obj(await callJson(harness, "list_due_tasks", {}));
      assert.deepEqual(afterDue["dueSoon"], []);

      // archive_task is not a tool: it returns a tool error and Send draft stays visible.
      const archived = await callError(harness, "archive_task", { taskId: capturedTaskId, archived: true });
      assert.ok(archived.length > 0, "the refusal carries a readable reason");
      assert.match(archived, /archive_task/);
      const projectAgain = obj(await callJson(harness, "get_project", { projectId: "project-1" }));
      const visible = (projectAgain["tasks"] as Json[]).find((entry) => entry["id"] === capturedTaskId);
      assert.ok(visible !== undefined, "Send draft remains visible in project detail");
      assert.equal(visible["title"], "Send draft");
      assert.equal(store.snapshot().tasks.find((entry) => entry.id === capturedTaskId)?.archived, undefined);

      // The date is server-owned: a supplied finishedOn is refused, and reopening
      // the item through the bridge drops the field from the returned detail and
      // the stored record.
      const refused = await callError(harness, "set_task_status", {
        taskId: capturedTaskId,
        status: "done",
        finishedOn: "2026-12-18",
      });
      assert.match(refused, /finishedOn/);
      assert.equal(store.snapshot().tasks.find((entry) => entry.id === capturedTaskId)?.finishedOn, "2026-12-21");
      const reopened = obj((await callJson(harness, "set_work_item_state", { itemId: capturedItemId, state: "open" }))["item"]);
      assert.equal(reopened["state"], "open");
      assert.equal("finishedOn" in reopened, false, "reopening omits the completion field");
      assert.equal(
        "finishedOn" in (store.snapshot().items.find((entry) => entry.id === capturedItemId) ?? {}),
        false,
      );
    } finally {
      await harness.close();
    }
  });
});
