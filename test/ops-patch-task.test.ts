/**
 * The `patch_task` operation of the loopback JSON endpoint and the MCP bridge:
 * one closed edit that copies only supplied editable fields into the store's
 * partial task edit and reports the saved task beside the actual scalar changes.
 *
 * Every scenario uses the reusable fixture of `test/mcp-harness.ts` with
 * invented fixtures. The store's own clock is pinned so completion dates and
 * activity instants are deterministic, and refusals are compared with the
 * previous snapshot, the committed `workspace.json` bytes and the activity
 * journal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { findOperation } from "../src/ops-tools.ts";
import { patchTaskOperation } from "../src/ops-writes.ts";
import type { Snapshot, Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

/** The raw HTTP reply of one loopback POST /api/ops request. */
interface RawReply {
  readonly status: number;
  readonly body: string;
}

function postJson(origin: string, payload: unknown): Promise<RawReply> {
  const url = new URL(origin);
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        method: "POST",
        path: "/api/ops",
        headers: {
          host: url.host,
          "content-type": "application/json",
          origin,
          "content-length": String(Buffer.byteLength(body)),
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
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

function obj(value: unknown): Json {
  return value as Json;
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

/** The committed workspace document: an independent view of what was saved. */
function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

async function withStoreClock(
  run: (started: McpHarness, clock: { at: (iso: string) => void; day: (month: number, day: number) => void }) => Promise<void>,
): Promise<void> {
  let now = new Date(2026, 11, 20, 12);
  const started = await startHarness({ storeNow: () => now });
  opened.push(started);
  const clock = {
    at(iso: string): void {
      now = new Date(iso);
    },
    day(month: number, day: number): void {
      now = new Date(2026, month - 1, day, 12);
    },
  };
  try {
    await run(started, clock);
  } finally {
    await started.close();
  }
}

/** Seed North / Build / Launch and one visible task in it. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createEngagement({ clientId: "client-1", name: "Support" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createProject({ engagementId: "engagement-2", name: "Renewals" });
  await store.createProject({ engagementId: "engagement-1", name: "Paused" });
  await store.createProject({ engagementId: "engagement-1", name: "Expansion" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Prepare outline",
    status: "waiting",
    priority: "high",
    owner: "Mira",
    dueDate: "2026-12-24",
    context: "Keep the appendix",
  });
}

describe("store: the queued beforeEdit callback", () => {
  it("runs once in the queue against a detached frozen pre-edit snapshot", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const seen: Snapshot[] = [];
      await started.store.updateTask("task-1", { title: "Revised outline" }, (snapshot) => {
        seen.push(snapshot);
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        assert.equal(Object.isFrozen(snapshot.tasks), true, "the snapshot's task list is frozen");
        const task = snapshot.tasks.find((entry) => entry.id === "task-1");
        assert.ok(task !== undefined);
        assert.equal(task.title, "Prepare outline", "the callback sees the pre-edit record");
        assert.throws(() => {
          (task as { title: string }).title = "Tampered";
        }, "the snapshot cannot be edited by the callback");
        assert.notEqual(snapshot, started.store.snapshot(), "the snapshot is detached from the store's own");
      });
      assert.equal(seen.length, 1, "the callback runs exactly once");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Revised outline");
    });
  });

  it("aborts the commit when the callback throws, keeping bytes and activity, and a later plain edit still succeeds", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      await assert.rejects(
        started.store.updateTask("task-1", { title: "Never saved" }, () => {
          throw new Error("refused before the edit");
        }),
        /refused before the edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "a refusal preserves the snapshot");
      assert.equal(committed(started), documentBefore, "a refusal preserves the committed bytes");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a refusal records no activity");

      const saved = await started.store.updateTask("task-1", { title: "Plain edit" });
      assert.equal(saved.title, "Plain edit", "a subsequent two-argument edit succeeds");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Plain edit");
    });
  });
});

describe("operations: patch_task directly", () => {
  it("D1: edits the restored task when the restoration and the patch are queued in the same turn", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("task", "task-1", true);
      const restore = started.store.setArchived("task", "task-1", false);
      const patch = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("patch_task", {
        taskId: "task-1",
        title: "Revised outline",
      }));
      const [, reply] = await Promise.all([restore, settle(patch)]);
      assert.equal(reply.status, 200, reply.body);
      const result = obj(obj(JSON.parse(reply.body))["result"]);
      assert.deepEqual(result["changes"], { title: { old: "Prepare outline", new: "Revised outline" } });
      assert.equal(taskRecord(started)["title"], "Revised outline");

      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const repeated = await patchTaskOperation(started.store, { taskId: "task-1", title: "Revised outline" });
      assert.deepEqual(repeated.changes, {}, "a repeated title reports no change");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a no-op records no activity");
    });
  });

  it("edits only the due date, keeping a dated note and every other field untouched", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.addTaskNote("task-1", "Outline approved");
      const original = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(original !== undefined);

      const result = await patchTaskOperation(started.store, { taskId: "task-1", dueDate: "2026-12-28" });
      assert.deepEqual(result.changes, { dueDate: { old: "2026-12-24", new: "2026-12-28" } });
      assert.equal(result.task.dueDate, "2026-12-28");
      assert.equal(result.task.title, "Prepare outline");
      assert.equal(result.task.owner, "Mira");
      assert.equal(result.task.status, "waiting");
      assert.equal(result.task.priority, "high");
      assert.equal(result.task.context, "Keep the appendix");
      assert.equal(result.task.projectId, "project-1");
      assert.deepEqual(result.task.scope, {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });

      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.deepEqual(stored, { ...original, dueDate: "2026-12-28" }, "only the date is replaced");
      assert.deepEqual(stored.notes, [{ text: "Outline approved", at: "2026-12-20T12:00:00.000Z" }]);
    });
  });

  it("keeps literal multiline context, replaces the complete context, clears text and removes a blank date", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const literal = "  Line one\nLine two  ";
      const replaced = await patchTaskOperation(started.store, { taskId: "task-1", context: literal });
      assert.deepEqual(replaced.changes, { context: { old: "Keep the appendix", new: literal } });
      assert.equal(replaced.task.context, literal, "context is stored literally and replaces the whole value");
      assert.equal(replaced.task.owner, "Mira", "omitted fields are preserved");

      const blanked = await patchTaskOperation(started.store, { taskId: "task-1", owner: "", context: "" });
      assert.deepEqual(blanked.changes, {
        owner: { old: "Mira", new: "" },
        context: { old: literal, new: "" },
      });
      assert.equal(blanked.task.owner, "");
      assert.equal(blanked.task.context, "");

      const undated = await patchTaskOperation(started.store, { taskId: "task-1", dueDate: "" });
      assert.deepEqual(undated.changes, { dueDate: { old: "2026-12-24", new: null } });
      assert.equal("dueDate" in undated.task, false, "a blank date removes the optional field");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.dueDate, undefined);
      assert.equal(stored?.title, "Prepare outline", "the title stays as stored");
    });
  });

  it("reports an empty change map and keeps the activity count on a same-value submission", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const documentBefore = committed(started);
      const result = await patchTaskOperation(started.store, { taskId: "task-1", title: "Prepare outline" });
      assert.deepEqual(result.changes, {}, "no difference means no change pair");
      assert.equal(result.task.title, "Prepare outline");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a same-value edit records nothing");
      assert.equal(committed(started), documentBefore, "a same-value edit writes the same document");
    });
  });

  it("refuses an empty edit and unknown or effectively archived targets", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-1" }),
        /Supply at least one field to change\./,
      );
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-99", title: "Nowhere" }),
        /Unknown task task-99\./,
      );
      await started.store.setArchived("task", "task-1", true);
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-1", title: "Hidden" }),
        /Unknown task task-1\./,
      );
    });
  });

  it("queues two edits without awaiting the first and reports the first saved value as the second old value", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const first = patchTaskOperation(started.store, { taskId: "task-1", title: "First saved" });
      const second = patchTaskOperation(started.store, { taskId: "task-1", title: "Second saved" });
      const [firstResult, secondResult] = await Promise.all([first, second]);
      assert.deepEqual(firstResult.changes, { title: { old: "Prepare outline", new: "First saved" } });
      assert.deepEqual(secondResult.changes, { title: { old: "First saved", new: "Second saved" } });
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Second saved");
    });
  });
});

describe("operations: patch_task scalar edits and refusals", () => {
  it("applies a valid multi-field edit and reports every changed scalar", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const result = await patchTaskOperation(started.store, {
        taskId: "task-1",
        title: "  Revised title  ",
        status: "in_progress",
        priority: "low",
        owner: "Ada",
        dueDate: "2027-01-11",
        context: "First line\nSecond line",
      });
      assert.deepEqual(result.changes, {
        title: { old: "Prepare outline", new: "  Revised title  " },
        status: { old: "waiting", new: "in_progress" },
        priority: { old: "high", new: "low" },
        owner: { old: "Mira", new: "Ada" },
        dueDate: { old: "2026-12-24", new: "2027-01-11" },
        context: { old: "Keep the appendix", new: "First line\nSecond line" },
      });
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.equal(stored.title, "  Revised title  ", "supplied text is kept literally");
      assert.equal(stored.status, "in_progress");
      assert.equal(stored.priority, "low");
      assert.equal(stored.owner, "Ada");
      assert.equal(stored.dueDate, "2027-01-11");
      assert.equal(stored.context, "First line\nSecond line");
      assert.equal(stored.projectId, "project-1", "the project link stays as stored");
    });
  });

  it("refuses blank titles, blank and invalid enums, malformed and impossible dates, keeping persisted state", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ taskId: "task-1", title: "   " }, /Title is required/],
        [{ taskId: "task-1", status: "" }, /Choose a valid status/],
        [{ taskId: "task-1", status: "finished" }, /Choose a valid status/],
        [{ taskId: "task-1", priority: "" }, /Choose a valid priority/],
        [{ taskId: "task-1", priority: "urgent" }, /Choose a valid priority/],
        [{ taskId: "task-1", dueDate: "24-12-2026" }, /Enter a valid date for due date/],
        [{ taskId: "task-1", dueDate: "2026-02-30" }, /Enter a valid date for due date/],
        [
          { taskId: "task-1", title: "Revised outline", dueDate: "2026-02-30" },
          /Enter a valid date for due date/,
        ],
      ];
      for (const [args, reason] of cases) {
        await assert.rejects(patchTaskOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the committed bytes`);
        assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "no activity is recorded");
      }
    });
  });

  it("records completion, repeated completion, reopening and refinishing against saved records", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started.store);

      clock.day(12, 21);
      const completed = await patchTaskOperation(started.store, { taskId: "task-1", status: "done" });
      assert.deepEqual(completed.changes, {
        status: { old: "waiting", new: "done" },
        finishedOn: { old: null, new: "2026-12-21" },
      });
      assert.equal(completed.task.finishedOn, "2026-12-21");
      let stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.finishedOn, "2026-12-21");
      const eventsAfterCompletion = started.store.snapshot().activity?.length ?? 0;

      // A repeated completion is a same-value edit: no change pair, no activity.
      const repeated = await patchTaskOperation(started.store, { taskId: "task-1", status: "done" });
      assert.deepEqual(repeated.changes, {});
      assert.equal(repeated.task.finishedOn, "2026-12-21");
      assert.equal(started.store.snapshot().activity?.length ?? 0, eventsAfterCompletion);

      // Reopening drops the completion day from the record and reports the removal.
      clock.day(12, 22);
      const reopened = await patchTaskOperation(started.store, { taskId: "task-1", status: "waiting" });
      assert.deepEqual(reopened.changes, {
        status: { old: "done", new: "waiting" },
        finishedOn: { old: "2026-12-21", new: null },
      });
      assert.equal("finishedOn" in reopened.task, false);
      stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.finishedOn, undefined);

      // Refinishing stamps the new local day, not the earlier one.
      clock.day(12, 23);
      const refinished = await patchTaskOperation(started.store, { taskId: "task-1", status: "done" });
      assert.deepEqual(refinished.changes, {
        status: { old: "waiting", new: "done" },
        finishedOn: { old: null, new: "2026-12-23" },
      });
      stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.finishedOn, "2026-12-23");
      const activity = started.store.snapshot().activity ?? [];
      const last = activity[activity.length - 1];
      assert.equal(last?.action, "edit");
      assert.equal(last?.targetKind, "task");
      assert.equal(last?.targetId, "task-1");
    });
  });
});

describe("operations: patch_task project selection", () => {
  it("assigns, reassigns, clears and keeps an unchanged project link", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const cleared = await patchTaskOperation(started.store, { taskId: "task-1", projectId: "" });
      assert.deepEqual(cleared.changes, { projectId: { old: "project-1", new: null } });
      assert.equal("projectId" in cleared.task, false, "a blank project id clears the link");
      assert.equal(cleared.task.scope.project, null);
      let stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.projectId, undefined);

      const assigned = await patchTaskOperation(started.store, { taskId: "task-1", projectId: "project-3" });
      assert.deepEqual(assigned.changes, { projectId: { old: null, new: "project-3" } });
      assert.equal(assigned.task.projectId, "project-3");
      assert.deepEqual(assigned.task.scope.project, { id: "project-3", name: "Paused" });

      const reassigned = await patchTaskOperation(started.store, { taskId: "task-1", projectId: "project-4" });
      assert.deepEqual(reassigned.changes, { projectId: { old: "project-3", new: "project-4" } });
      stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.projectId, "project-4");
      assert.equal(stored?.title, "Prepare outline", "the rest of the task stays as stored");

      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const unchanged = await patchTaskOperation(started.store, { taskId: "task-1", projectId: "project-4" });
      assert.deepEqual(unchanged.changes, {}, "an unchanged selection changes nothing");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore);
    });
  });

  it("refuses missing, hidden, whitespace-only and padded project ids and cross-engagement selections, keeping persisted state", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-3", true);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ taskId: "task-1", projectId: "project-99" }, /No project with id "project-99"/],
        [{ taskId: "task-1", projectId: "project-3" }, /No project with id "project-3"/],
        [{ taskId: "task-1", projectId: "   " }, /Project must be a nonblank project id/],
        [{ taskId: "task-1", projectId: " project-1 " }, /No project with id " project-1 "/],
        [{ taskId: "task-1", projectId: "project-2" }, /Project "project-2" does not belong to Engagement "engagement-1"/],
      ];
      for (const [args, reason] of cases) {
        await assert.rejects(patchTaskOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the committed bytes`);
        assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "no activity is recorded");
      }
    });
  });
});

/** Seed North / Build / Launch with one open visible task named task-1. */
async function seedOpen(store: Store, title = "Prepare outline", dueDate = "2026-12-24"): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createEngagement({ clientId: "client-1", name: "Support" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createProject({ engagementId: "engagement-2", name: "Renewals" });
  await store.createProject({ engagementId: "engagement-1", name: "Paused" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title,
    dueDate,
  });
}

/** The only reads whose task results carry the stored context, so the only safe sources before a replacement. */
const COMPLETE_TASK_READS = ["list_open_tasks", "get_engagement", "get_project"];

/**
 * The context-read advice of a guidance surface: from `read the task first` up to
 * `stopAt`, the claim that introduces the replacement warning, so a legitimate ID
 * source list or dated-note instruction outside it can neither satisfy nor
 * invalidate the check.
 */
function contextReadAdvice(surface: string, stopAt: string): string {
  const start = surface.indexOf("read the task first");
  assert.notEqual(start, -1, "the guidance tells the caller to read the task first");
  const end = surface.indexOf(stopAt, start);
  assert.notEqual(end, -1, `the context-read advice ends before ${stopAt}`);
  return surface.slice(start, end);
}

/** Every snake_case operation name the fragment names, independent of Markdown formatting or order. */
function operationNames(fragment: string): string[] {
  const names = new Set<string>();
  for (const match of fragment.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) names.add(match[0]);
  return [...names].sort();
}

function expectedContextReads(): string[] {
  return [...COMPLETE_TASK_READS].sort();
}

function taskRecord(started: McpHarness, id = "task-1"): Json {
  const task = started.store.snapshot().tasks.find((entry) => entry.id === id);
  assert.ok(task !== undefined, `the snapshot holds ${id}`);
  return task as unknown as Json;
}

describe("operations: patch_task discovery and MCP D1, D2 and D3", () => {
  it("advertises patch_task with an eight-property closed schema and the replacement instructions", async () => {
    await withStoreClock(async (started) => {
      const listed = await started.client.listTools();
      const tool = listed.tools.find((entry) => entry.name === "patch_task");
      assert.ok(tool !== undefined, "the catalogue advertises patch_task");
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, { readonly type: string; readonly description: string }>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schema = tool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(schema.properties), [
        "taskId",
        "title",
        "status",
        "priority",
        "owner",
        "dueDate",
        "context",
        "projectId",
      ]);
      assert.deepEqual([...schema.required], ["taskId"]);
      assert.equal(schema.additionalProperties, false);
      for (const key of Object.keys(schema.properties)) {
        assert.equal(schema.properties[key].type, "string", `${key} is a string`);
      }
      const text = JSON.stringify(tool);
      for (const word of [
        "list_open_tasks",
        "get_engagement",
        "get_project",
        "create_task",
        "open, in_progress, waiting, done",
        "low, normal, high",
        "Supply at least one field to change.",
        "Title is required",
        "Enter a valid date for due date",
        "Choose a valid status",
        "Choose a valid priority",
        "replaces the complete stored context",
        "read the task first",
        "changes",
        "finishedOn",
        "Unknown task",
        "No project with id",
      ]) {
        assert.ok(text.includes(word), `discovery names ${word}`);
      }
    });
  });

  it("advertises only the complete-task reads before context replacement in the patch_task description", async () => {
    await withStoreClock(async (started) => {
      const listed = await started.client.listTools();
      const tool = listed.tools.find((entry) => entry.name === "patch_task");
      assert.ok(tool !== undefined, "the catalogue advertises patch_task");
      const description = tool.description ?? "";
      const advice = contextReadAdvice(description, ", and always include");
      assert.deepEqual(operationNames(advice), expectedContextReads(), "the read advice names exactly the complete-task reads");
      assert.ok(advice.includes("current context"), "the read advice explains those results carry the current context");
      assert.ok(description.includes("replaces the complete stored context"), "the description keeps the replacement warning");
      const preserve = description.slice(description.indexOf("always include the full text"));
      assert.ok(
        preserve.startsWith("always include the full text the user wants kept"),
        "the description still tells the caller to resend the full text to keep",
      );
      assert.ok(description.includes("list_task_notes") && description.includes("add_task_note"), "note guidance stays separate");
    });
  });

  it("documents the complete-task reads and the Keep the appendix preservation advice in the README patch_task example", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const example = readme.slice(readme.indexOf("`patch_task({taskId, …})`"));
    assert.ok(example.includes("Keep the appendix"), "the patch_task example keeps the task-1 context");
    const start = example.indexOf("`title`, `owner` and `context` are stored literally");
    assert.notEqual(start, -1, "README keeps the patch_task replacement paragraph");
    const rest = example.slice(start);
    const lineEnd = rest.indexOf("\n");
    const paragraph = lineEnd === -1 ? rest : rest.slice(0, lineEnd);
    const advice = contextReadAdvice(paragraph, " and resend");
    assert.deepEqual(operationNames(advice), expectedContextReads(), "the README advice names exactly the complete-task reads");
    assert.ok(advice.includes("current context"), "the README advice explains those results carry the current context");
    assert.ok(paragraph.includes("replaces the complete stored context"), "the README keeps the replacement warning");
    const resend = paragraph.slice(paragraph.indexOf(" and resend"));
    assert.ok(resend.includes("resend the existing text you want preserved"), "the README tells readers to resend the text to keep");
    assert.ok(resend.includes("Keep the appendix"), "the README names the task-1 text that must survive replacement");
    assert.ok(
      paragraph.includes("add_task_note") && paragraph.includes("list_task_notes"),
      "the separate dated-note guidance still identifies list_task_notes",
    );
  });

  it("D1: returns the saved task with its named scope and only the changed date, keeping the stored note", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.addTaskNote("task-1", "Outline approved");
      const original = taskRecord(started);
      const outcome = await started.client.callTool({
        name: "patch_task",
        arguments: { taskId: "task-1", dueDate: "2026-12-28" },
      });
      assert.notEqual(outcome.isError, true);
      const result = obj(JSON.parse(singleText(outcome)));
      assert.deepEqual(result["changes"], { dueDate: { old: "2026-12-24", new: "2026-12-28" } });
      const task = obj(result["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["title"], "Prepare outline");
      assert.equal(task["status"], "waiting");
      assert.equal(task["priority"], "high");
      assert.equal(task["owner"], "Mira");
      assert.equal(task["context"], "Keep the appendix");
      assert.equal(task["dueDate"], "2026-12-28");
      assert.deepEqual(task["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      const stored = taskRecord(started);
      const expected: Json = { ...original, dueDate: "2026-12-28" };
      assert.deepEqual(stored, expected, "only the due date is replaced");
      assert.deepEqual(stored["notes"], [{ text: "Outline approved", at: "2026-12-20T12:00:00.000Z" }]);
    });
  });

  it("D2: refuses an impossible date beside a valid title and keeps the stored record, bytes and activity", async () => {
    await withStoreClock(async (started) => {
      await seedOpen(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const refusal = await callError(started, "patch_task", {
        taskId: "task-1",
        title: "Revised outline",
        dueDate: "2026-02-30",
      });
      assert.equal(refusal, "Enter a valid date for due date");
      const stored = taskRecord(started);
      assert.equal(stored["title"], "Prepare outline");
      assert.equal(stored["dueDate"], "2026-12-24");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore);
    });
  });

  it("D3: refuses the undeclared archival field, then an empty edit, leaving the open task untouched", async () => {
    await withStoreClock(async (started) => {
      await seedOpen(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const forbidden = await callError(started, "patch_task", {
        taskId: "task-1",
        status: "done",
        archived: true,
      });
      assert.equal(forbidden, "Unknown argument: archived.");
      const empty = await callError(started, "patch_task", { taskId: "task-1" });
      assert.equal(empty, "Supply at least one field to change.");
      const stored = taskRecord(started);
      assert.equal(stored["status"], "open");
      assert.equal(stored["finishedOn"], undefined);
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore);
    });
  });
});

describe("operations: patch_task through POST /api/ops", () => {
  it("answers 200 for a successful edit and 400 or 404 for every refusal envelope", async () => {
    await withStoreClock(async (started) => {
      await seedOpen(started.store);
      await started.store.setArchived("project", "project-3", true);
      const success = await postJson(started.origin, {
        operation: "patch_task",
        arguments: { taskId: "task-1", title: "Revised outline" },
      });
      assert.equal(success.status, 200, success.body);
      const payload = obj(JSON.parse(success.body));
      const result = obj(payload["result"]);
      assert.deepEqual(result["changes"], { title: { old: "Prepare outline", new: "Revised outline" } });
      assert.equal(obj(result["task"])["title"], "Revised outline");

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const refusals: [Record<string, unknown>, number, string][] = [
        [{}, 400, "Missing argument: taskId."],
        [{ taskId: "" }, 400, "Argument taskId must not be blank."],
        [{ taskId: "   " }, 400, "Argument taskId must not be blank."],
        [{ taskId: 7 }, 400, "Argument taskId must be a string."],
        [{ taskId: "task-1", title: 5 }, 400, "Argument title must be a string."],
        [{ taskId: "task-1", archived: true }, 400, "Unknown argument: archived."],
        [{ taskId: "task-1", clientId: "client-2" }, 400, "Unknown argument: clientId."],
        [{ taskId: "task-1", engagementId: "engagement-2" }, 400, "Unknown argument: engagementId."],
        [{ taskId: "task-1", clearProject: true }, 400, "Unknown argument: clearProject."],
        [{ taskId: "task-1", finishedOn: "2026-12-18" }, 400, "Unknown argument: finishedOn."],
        [{ taskId: "task-1", notes: [] }, 400, "Unknown argument: notes."],
        [{ taskId: "task-1" }, 400, "Supply at least one field to change."],
        [{ taskId: "task-1", title: "  " }, 400, "Title is required"],
        [{ taskId: "task-1", status: "nope" }, 400, "Choose a valid status"],
        [{ taskId: "task-1", priority: "urgent" }, 400, "Choose a valid priority"],
        [{ taskId: "task-1", dueDate: "2026-13-01" }, 400, "Enter a valid date for due date"],
        [{ taskId: "task-1", projectId: "project-99" }, 400, 'No project with id "project-99"'],
        [{ taskId: "task-1", projectId: "   " }, 400, "Project must be a nonblank project id"],
        [{ taskId: "task-1", projectId: "project-3" }, 400, 'No project with id "project-3"'],
        [{ taskId: "task-1", projectId: "project-2" }, 400, 'Project "project-2" does not belong to Engagement "engagement-1"'],
        [{ taskId: "task-9", title: "Nowhere" }, 404, "Unknown task task-9."],
      ];
      for (const [args, status, error] of refusals) {
        const reply = await postJson(started.origin, { operation: "patch_task", arguments: args });
        assert.equal(reply.status, status, `${JSON.stringify(args)} status`);
        assert.deepEqual(JSON.parse(reply.body), { error }, `${JSON.stringify(args)} body`);
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the bytes`);
        assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "no activity is recorded");
      }

      // A hidden task is the same 404 as a missing one; its archived sibling stays invisible.
      await started.store.setArchived("task", "task-1", true);
      const hiddenBefore = JSON.stringify(started.store.snapshot());
      const hidden = await postJson(started.origin, {
        operation: "patch_task",
        arguments: { taskId: "task-1", title: "Hidden" },
      });
      assert.equal(hidden.status, 404);
      assert.deepEqual(JSON.parse(hidden.body), { error: "Unknown task task-1." });
      assert.equal(JSON.stringify(started.store.snapshot()), hiddenBefore);
    });
  });

  it("guards the pending reply and maps a failing store to a generic 500 through runOperation", async () => {
    await withStoreClock(async (started) => {
      await seedOpen(started.store);
      const store = started.store;
      const pending = runOperation(store, () => new Date(2026, 11, 21, 12), bytes("patch_task", {
        taskId: "task-1",
        status: "done",
      }));
      assert.throws(() => Reflect.get(pending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(pending, "body"), "the body is guarded until the write settles");
      const settled = await settle(pending);
      assert.equal(settled.status, 200);
      const payload = obj(obj(JSON.parse(settled.body))["result"]);
      // The completion day is the store's own commit clock (2026-12-20 here).
      assert.deepEqual(payload["changes"], {
        status: { old: "open", new: "done" },
        finishedOn: { old: null, new: "2026-12-20" },
      });

      const failingStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "updateTask") {
            return () => Promise.reject(new Error("boom at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const failed = await settle(
        runOperation(failingStore, () => new Date(2026, 11, 21, 12), bytes("patch_task", { taskId: "task-1", title: "T" })),
      );
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: "An unexpected error occurred." });
      assert.equal(failed.body.includes("/tmp/secret"), false);

      // The catalogue's production schema keeps allowBlank on all seven editable properties.
      const declared = findOperation("patch_task");
      assert.ok(declared !== undefined);
      for (const key of ["title", "status", "priority", "owner", "dueDate", "context", "projectId"]) {
        const property = declared.inputSchema.properties[key];
        const scalar = property as { readonly type: string; readonly allowBlank?: boolean; readonly choices?: readonly string[] };
        assert.equal(scalar.type, "string", `${key} is a string property`);
        assert.equal(scalar.allowBlank, true, `${key} allows a blank value`);
        assert.equal(scalar.choices, undefined, `${key} leaves choices to the store`);
      }
    });
  });
});

describe("operations: D4 queued client archival hides records from the following writes", () => {
  it("refuses both later writes, keeps their records and records one archive event", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const rateBefore = started.store.snapshot().engagements.find((entry) => entry.id === "engagement-1")?.hourlyRate;
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const archive = started.store.setArchived("client", "client-1", true);
      const taskPatch = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("patch_task", {
        taskId: "task-1",
        title: "Revised outline",
      }));
      const rateSet = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("set_engagement_rate", {
        engagementId: "engagement-1",
        hourlyRate: 120,
      }));
      const [, taskReply, rateReply] = await Promise.all([archive, settle(taskPatch), settle(rateSet)]);
      assert.equal(taskReply.status, 404, taskReply.body);
      assert.deepEqual(JSON.parse(taskReply.body), { error: "Unknown task task-1." });
      assert.equal(rateReply.status, 404, rateReply.body);
      assert.deepEqual(JSON.parse(rateReply.body), { error: "Unknown engagement engagement-1." });
      assert.equal(taskRecord(started)["title"], "Prepare outline");
      assert.equal(
        started.store.snapshot().engagements.find((entry) => entry.id === "engagement-1")?.hourlyRate,
        rateBefore,
      );
      const activity = started.store.snapshot().activity ?? [];
      assert.equal(activity.length, activityBefore + 1, "only the archive event is recorded");
      const last = activity[activity.length - 1];
      assert.equal(last?.action, "archive");
      assert.equal(last?.targetKind, "client");
      assert.equal(last?.targetId, "client-1");
    });
  });
});
