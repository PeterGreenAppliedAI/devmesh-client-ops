/**
 * Structured validation diagnostics across the loopback operations boundary:
 * the assistant's form-equivalent corrections survive a rewritable validator
 * message (the store's wrapper keeps every diagnostic identity and changes only
 * the readable message to `Please revise.`), while operation-specific raw
 * refusals, untagged sentences and unrelated operations stay untouched.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import {
  createClientOperation,
  createMeetingOperation,
  patchMeetingOperation,
  patchTaskOperation,
  patchWorkItemOperation,
  setClientRateOperation,
  setEngagementRateOperation,
} from "../src/ops-writes.ts";
import type { Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { seedSelection } from "./fixtures/time-billing-review.ts";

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
        headers: { host: url.host, origin, "content-type": "application/json" },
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

async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

/** One queued-method wrapper's handle; restoring deletes the instance override. */
interface Wrapped {
  restore(): void;
}

/**
 * Replace one store method on the harness-owned instance for a single scenario:
 * the bound original runs unchanged and every rejection passes through
 * `rewrite`, which by default keeps the diagnostic and changes only the message.
 */
function wrapStore<K extends keyof Store>(
  store: Store,
  method: K,
  rewrite: (error: unknown) => unknown = reword,
): Wrapped {
  const key = method as string;
  const record = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = record[key].bind(store);
  record[key] = (...args: unknown[]) => {
    const result = original(...args);
    if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
      return Promise.resolve(result).catch((error: unknown) => {
        throw rewrite(error);
      });
    }
    try {
      return result;
    } catch (error) {
      throw rewrite(error);
    }
  };
  return {
    restore(): void {
      delete record[key];
    },
  };
}

/** Replace one synchronous store method so every call throws the supplied error. */
function injectSync<K extends keyof Store>(store: Store, method: K, error: unknown): Wrapped {
  const key = method as string;
  const record = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  record[key] = () => {
    throw error;
  };
  return {
    restore(): void {
      delete record[key];
    },
  };
}

/** Replace one store method so every call is refused with the supplied error. */
function injectStore<K extends keyof Store>(store: Store, method: K, error: unknown): Wrapped {
  const key = method as string;
  const record = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  record[key] = () => Promise.reject(error);
  return {
    restore(): void {
      delete record[key];
    },
  };
}

/** Keep the readable message, rewrite nothing: an injected error is asserted verbatim. */
/** Keep the structured diagnostic, rewrite only the readable message. */
function reword(error: unknown): unknown {
  if (error instanceof ValidationError) return new ValidationError("Please revise.", error.diagnostic);
  return error;
}

function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

function taskRecord(store: Store, id = "task-1"): Json {
  const task = store.snapshot().tasks.find((entry) => entry.id === id);
  assert.ok(task !== undefined, `snapshot holds ${id}`);
  return task as unknown as Json;
}

function meetingRecord(store: Store, id = "meeting-1"): Json {
  const meeting = store.snapshot().meetings.find((entry) => entry.id === id);
  assert.ok(meeting !== undefined, `snapshot holds ${id}`);
  return meeting as unknown as Json;
}

/** The seeded workspace plus one visible task-1 and meeting-1 under project-1. */
async function seedWork(store: Store): Promise<void> {
  await seedSelection(store);
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Prepare outline",
    dueDate: "2026-12-24",
  });
  await store.createMeeting({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Kickoff",
    date: "2026-12-18",
  });
}

describe("operations: validation diagnostics survive a rewritten message", () => {
  it("D1: create_client maps a reworded required-name diagnostic to Name is required on every transport", async () => {
    await withHarness(async (started) => {
      const before = started.store.snapshot().clients.length;
      const wrapper = wrapStore(started.store, "createClient");
      try {
        const http = await postJson(started.origin, { operation: "create_client", arguments: { name: "   " } });
        assert.equal(http.status, 400);
        assert.deepEqual(JSON.parse(http.body), { error: "Name is required" });
        assert.equal(await callError(started, "create_client", { name: "   " }), "Name is required");
        // The direct create handler keeps the store's raw reason: the form
        // correction is applied at the JSON boundary only.
        await assert.rejects(createClientOperation(started.store, { name: "   " }), /Please revise\./);
        const settled = await settle(
          runOperation(started.store, () => new Date(), bytes("create_client", { name: "   " })),
        );
        assert.equal(settled.status, 400);
        assert.deepEqual(JSON.parse(settled.body), { error: "Name is required" });
      } finally {
        wrapper.restore();
      }
      assert.equal(started.store.snapshot().clients.length, before, "the client count stays unchanged");
      const corrected = await callJson(started, "create_client", { name: "Acme" });
      assert.equal(obj(corrected["client"])["name"], "Acme");
      assert.equal(started.store.snapshot().clients.length, before + 1);
    });
  });
});

describe("operations: hierarchy families, untagged sentences and unrelated operations", () => {
  it("covers hierarchy families, untagged sentences and unrelated operations keeping their raw reasons", async () => {
    await withHarness(async (started) => {
      await seedSelection(started.store);
      const blankEngagement = await postJson(started.origin, {
        operation: "create_engagement",
        arguments: { clientId: "client-1", name: "  " },
      });
      assert.equal(blankEngagement.status, 400);
      assert.deepEqual(JSON.parse(blankEngagement.body), { error: "Name is required" });
      const badProjectStatus = await postJson(started.origin, {
        operation: "create_project",
        arguments: { engagementId: "engagement-1", name: "Launch", status: "nope" },
      });
      assert.deepEqual(JSON.parse(badProjectStatus.body), { error: "Choose a valid status" });

      const untagged = wrapStore(started.store, "createClient", () =>
        new ValidationError("client.name must be nonblank"),
      );
      try {
        const reply = await postJson(started.origin, { operation: "create_client", arguments: { name: "  " } });
        assert.deepEqual(JSON.parse(reply.body), { error: "client.name must be nonblank" });
      } finally {
        untagged.restore();
      }

      const unrelatedDiagnostic = new ValidationError("client.name must be nonblank", {
        kind: "record_field",
        family: "client",
        field: "name",
        reason: "required",
      });
      const unrelated = injectStore(started.store, "createTask", unrelatedDiagnostic);
      try {
        const reply = await postJson(started.origin, {
          operation: "create_task",
          arguments: { engagementId: "engagement-1", title: "Plan" },
        });
        assert.deepEqual(JSON.parse(reply.body), { error: "client.name must be nonblank" });
      } finally {
        unrelated.restore();
      }

      const hierarchyDiagnostic = new ValidationError("engagement.status must be one of planned, active, on_hold, completed", {
        kind: "record_field",
        family: "engagement",
        field: "status",
        reason: "invalid_choice",
        allowed: ["planned", "active", "on_hold", "completed"],
      });
      const read = injectSync(started.store, "snapshot", hierarchyDiagnostic);
      try {
        const reply = await settle(runOperation(started.store, () => new Date(), bytes("list_time_entries", {})));
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), {
          error: "engagement.status must be one of planned, active, on_hold, completed",
        });
      } finally {
        read.restore();
      }
    });
  });
});

describe("operations: task diagnostics", () => {
  it("D2: patch_task maps a reworded invalid-date diagnostic and keeps the stored due date", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wrapper = wrapStore(started.store, "updateTask");
      try {
        await assert.rejects(
          patchTaskOperation(started.store, { taskId: "task-1", dueDate: "2026-02-30" }),
          /Enter a valid date for due date/,
        );
        for (const dueDate of ["2026-02-30", "24-12-2026"]) {
          const reply = await postJson(started.origin, { operation: "patch_task", arguments: { taskId: "task-1", dueDate } });
          assert.equal(reply.status, 400);
          assert.deepEqual(JSON.parse(reply.body), { error: "Enter a valid date for due date" });
          const operation = await settle(
            runOperation(started.store, () => new Date(), bytes("patch_task", { taskId: "task-1", dueDate })),
          );
          assert.equal(operation.status, 400);
          assert.deepEqual(JSON.parse(operation.body), { error: "Enter a valid date for due date" });
        }
        assert.equal(
          await callError(started, "patch_task", { taskId: "task-1", dueDate: "2026-02-30" }),
          "Enter a valid date for due date",
        );
      } finally {
        wrapper.restore();
      }
      assert.equal(taskRecord(started.store)["dueDate"], "2026-12-24");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      const corrected = await callJson(started, "patch_task", { taskId: "task-1", dueDate: "2027-01-05" });
      assert.equal(obj(corrected["task"])["dueDate"], "2027-01-05");
    });
  });

  it("covers reworded task title and status, create-task date wording and untagged task sentences", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      const wrapper = wrapStore(started.store, "updateTask");
      try {
        assert.equal(await callError(started, "patch_task", { taskId: "task-1", title: "   " }), "Title is required");
        assert.equal(
          await callError(started, "patch_task", { taskId: "task-1", status: "finished" }),
          "Choose a valid status",
        );
        assert.equal(
          await callError(started, "set_task_status", { taskId: "task-1", status: "finished" }),
          "Choose a valid status",
        );
        await assert.rejects(patchTaskOperation(started.store, { taskId: "task-1", title: "  " }), /Title is required/);
        assert.equal(taskRecord(started.store)["title"], "Prepare outline");
        const corrected = await callJson(started, "patch_task", { taskId: "task-1", title: "Revised outline" });
        assert.equal(obj(corrected["task"])["title"], "Revised outline");
      } finally {
        wrapper.restore();
      }

      const createWrapper = wrapStore(started.store, "createTask");
      try {
        const reply = await postJson(started.origin, {
          operation: "create_task",
          arguments: { engagementId: "engagement-1", title: "Plan", dueDate: "2026-02-30" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: "Enter a valid date for due date" });
      } finally {
        createWrapper.restore();
      }

      const untagged = injectStore(
        started.store,
        "updateTask",
        new ValidationError("task.title must be nonblank"),
      );
      try {
        const reply = await postJson(started.origin, {
          operation: "patch_task",
          arguments: { taskId: "task-1", title: "  " },
        });
        assert.deepEqual(JSON.parse(reply.body), { error: "task.title must be nonblank" });
      } finally {
        untagged.restore();
      }

      const earlyStatus = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "Plan", status: "finished" },
      });
      assert.deepEqual(JSON.parse(earlyStatus.body), { error: "Choose a valid status" });
      const earlyPriority = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "Plan", priority: "urgent" },
      });
      assert.deepEqual(JSON.parse(earlyPriority.body), { error: "Argument priority must be one of low, normal, high." });
    });
  });
});

describe("operations: project chain and hierarchy rates", () => {
  it("D3: patch_meeting maps a reworded queued project mismatch and keeps the stored project", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      await started.store.createProject({ engagementId: "engagement-2", name: "Renewals" });
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wrapper = wrapStore(started.store, "updateMeeting");
      try {
        await assert.rejects(
          patchMeetingOperation(started.store, { meetingId: "meeting-1", projectId: "project-2" }),
          /Project "project-2" does not belong to Engagement "engagement-1"/,
        );
        const wanted = { error: 'Project "project-2" does not belong to Engagement "engagement-1"' };
        const reply = await postJson(started.origin, {
          operation: "patch_meeting",
          arguments: { meetingId: "meeting-1", projectId: "project-2" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), wanted);
        const operation = await settle(
          runOperation(started.store, () => new Date(), bytes("patch_meeting", { meetingId: "meeting-1", projectId: "project-2" })),
        );
        assert.equal(operation.status, 400);
        assert.deepEqual(JSON.parse(operation.body), wanted);
        assert.equal(
          await callError(started, "patch_meeting", { meetingId: "meeting-1", projectId: "project-2" }),
          wanted.error,
        );
      } finally {
        wrapper.restore();
      }
      assert.equal(meetingRecord(started.store)["projectId"], "project-1");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      const corrected = await callJson(started, "patch_meeting", { meetingId: "meeting-1", projectId: "project-1" });
      assert.equal(obj(corrected["meeting"])["projectId"], "project-1");

      const mismatched = wrapStore(started.store, "updateMeeting", (error: unknown) => {
        if (error instanceof ValidationError && error.diagnostic?.kind === "placement") {
          return new ValidationError("Please revise.", { ...error.diagnostic, links: ["project-2", "engagement-1", "engagement-1"] });
        }
        return reword(error);
      });
      try {
        const reply = await postJson(started.origin, {
          operation: "patch_meeting",
          arguments: { meetingId: "meeting-1", projectId: "project-2" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: "Please revise." });
      } finally {
        mismatched.restore();
      }
    });
  });

  it("D4: the engagement rate setter maps a reworded precision diagnostic and keeps the stored rate", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wanted = "Hourly rate ($, optional) must be a nonnegative dollar amount with at most two decimal places";
      const wrapper = wrapStore(started.store, "updateEngagement");
      try {
        await assert.rejects(
          setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 1.001 }),
          new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        );
        const reply = await postJson(started.origin, {
          operation: "set_engagement_rate",
          arguments: { engagementId: "engagement-1", hourlyRate: 1.001 },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: wanted });
        const operation = await settle(
          runOperation(started.store, () => new Date(), bytes("set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 1.001 })),
        );
        assert.equal(operation.status, 400);
        assert.deepEqual(JSON.parse(operation.body), { error: wanted });
      } finally {
        wrapper.restore();
      }
      const engagement = started.store.snapshot().engagements.find((entry) => entry.id === "engagement-1");
      assert.equal(engagement?.hourlyRate, 100, "the stored rate stays unchanged");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      const corrected = await callJson(started, "set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 120.5 });
      assert.equal(obj(corrected["engagement"])["hourlyRate"], 120.5);
    });
  });

  it("maps a reworded negative client rate and keeps the unmodified range refusal on both setters", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      await started.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      const rangeMessage = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";
      for (const [operation, idKey, id] of [
        ["set_client_rate", "clientId", "client-1"],
        ["set_engagement_rate", "engagementId", "engagement-1"],
      ] as const) {
        const reply = await postJson(started.origin, { operation, arguments: { [idKey]: id, hourlyRate: 200 } });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: rangeMessage });
      }

      const clientWrapper = wrapStore(started.store, "updateClient");
      try {
        const wanted = "Hourly rate ($) must be a nonnegative dollar amount with at most two decimal places";
        await assert.rejects(
          setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: -5 }),
          (error: unknown) => error instanceof Error && error.message === wanted,
        );
        const reply = await postJson(started.origin, {
          operation: "set_client_rate",
          arguments: { clientId: "client-1", hourlyRate: -5 },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: wanted });
        const operation = await settle(
          runOperation(started.store, () => new Date(), bytes("set_client_rate", { clientId: "client-1", hourlyRate: -5 })),
        );
        assert.equal(operation.status, 400);
        assert.deepEqual(JSON.parse(operation.body), { error: wanted });
      } finally {
        clientWrapper.restore();
      }
      const client = started.store.snapshot().clients.find((entry) => entry.id === "client-1");
      assert.equal(client?.hourlyRate, undefined, "the stored client price stays unset");
      const corrected = await callJson(started, "set_client_rate", { clientId: "client-1", hourlyRate: 110.25 });
      assert.equal(obj(corrected["client"])["hourlyRate"], 110.25);
    });
  });
});

describe("operations: item and meeting diagnostics", () => {
  it("maps reworded item kind, state and title errors and keeps the record unchanged", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      await started.store.createItem({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        kind: "question",
        title: "Pick launch week",
      });
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const wrapper = wrapStore(started.store, "updateItem");
      try {
        await assert.rejects(
          patchWorkItemOperation(started.store, { itemId: "item-1", kind: "bogus" }),
          /Choose a valid kind/,
        );
        assert.equal(
          await callError(started, "patch_work_item", { itemId: "item-1", kind: "bogus" }),
          "Choose a valid kind",
        );
        assert.equal(await callError(started, "patch_work_item", { itemId: "item-1", title: "   " }), "Title is required");
        assert.equal(
          await callError(started, "set_work_item_state", { itemId: "item-1", state: "bogus" }),
          "Choose a valid state",
        );
        const reply = await postJson(started.origin, {
          operation: "patch_work_item",
          arguments: { itemId: "item-1", state: "bogus" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: "Choose a valid state" });
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
        const corrected = await callJson(started, "patch_work_item", { itemId: "item-1", kind: "decision" });
        assert.equal(obj(corrected["item"])["kind"], "decision");
      } finally {
        wrapper.restore();
      }
      const schemaRefusal = await postJson(started.origin, {
        operation: "create_work_item",
        arguments: { engagementId: "engagement-1", title: "Plan", kind: "bogus" },
      });
      assert.deepEqual(JSON.parse(schemaRefusal.body), {
        error: "Argument kind must be one of decision, question, blocker, commitment, waiting, follow_up.",
      });
    });
  });

  it("maps reworded meeting date and title errors and leaves the raw create refusal unchanged", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const wrapper = wrapStore(started.store, "updateMeeting");
      try {
        await assert.rejects(
          patchMeetingOperation(started.store, { meetingId: "meeting-1", date: "2026-02-30" }),
          /Enter a valid date for date/,
        );
        for (const [args, wanted] of [
          [{ meetingId: "meeting-1", date: "2026-02-30" }, "Enter a valid date for date"],
          [{ meetingId: "meeting-1", date: "2026-13-01" }, "Enter a valid date for date"],
          [{ meetingId: "meeting-1", title: "  " }, "Title is required"],
        ] as const) {
          const reply = await postJson(started.origin, { operation: "patch_meeting", arguments: args });
          assert.equal(reply.status, 400);
          assert.deepEqual(JSON.parse(reply.body), { error: wanted });
          const operation = await settle(runOperation(started.store, () => new Date(), bytes("patch_meeting", args)));
          assert.equal(operation.status, 400);
          assert.deepEqual(JSON.parse(operation.body), { error: wanted });
        }
        assert.equal(meetingRecord(started.store)["date"], "2026-12-18");
        assert.equal(meetingRecord(started.store)["title"], "Kickoff");
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      } finally {
        wrapper.restore();
      }
      const corrected = await callJson(started, "patch_meeting", { meetingId: "meeting-1", date: "2027-01-05" });
      assert.equal(obj(corrected["meeting"])["date"], "2027-01-05");
    });
  });

  it("keeps the raw create_meeting refusal beside the reworded patch translation and leaves item and meeting creation raw", async () => {
    await withHarness(async (started) => {
      await seedWork(started.store);
      const created = await callJson(started, "create_work_item", {
        engagementId: "engagement-1",
        title: "Pick launch week",
        kind: "question",
      });
      assert.equal(obj(created["item"])["kind"], "question");
      const meetingWrapper = wrapStore(started.store, "createMeeting");
      try {
        const reply = await postJson(started.origin, {
          operation: "create_meeting",
          arguments: { engagementId: "engagement-1", title: "Review", date: "2026-02-30" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: "Please revise." });
      } finally {
        meetingWrapper.restore();
      }
      const itemWrapper = wrapStore(started.store, "createItem");
      try {
        const reply = await postJson(started.origin, {
          operation: "create_work_item",
          arguments: { engagementId: "engagement-1", title: "Plan", kind: "question" },
        });
        assert.equal(reply.status, 200, reply.body);
      } finally {
        itemWrapper.restore();
      }
      const emptyTitle = wrapStore(started.store, "createItem");
      try {
        const reply = await postJson(started.origin, {
          operation: "create_work_item",
          arguments: { engagementId: "engagement-1", title: "   ", kind: "question" },
        });
        assert.equal(reply.status, 400);
        assert.deepEqual(JSON.parse(reply.body), { error: "Please revise." });
      } finally {
        emptyTitle.restore();
      }
    });
  });
});
