/**
 * The operations error boundary's missing-target diagnostics: visibility
 * refusals carry structured family and id, the placement resolver keeps its
 * exact identity, the time-entry mutations carry the failed lookup's record
 * identity, and the API renders `Unknown <family> <id>.` from that structure
 * alone, whatever the exception prose says. Everything else keeps the generic
 * `Not found.` and a store failure keeps the fixed `500`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError, ValidationError } from "../src/model.ts";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { seedComplete, seedSelection } from "./fixtures/time-billing-review.ts";

type Json = Record<string, unknown>;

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

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
}

async function dispatch(
  started: McpHarness,
  operation: string,
  args: Record<string, unknown>,
): Promise<{ readonly status: number; readonly envelope: unknown; readonly body: string }> {
  const reply = await settle(runOperation(started.store, () => new Date(), bytes(operation, args)));
  return { status: reply.status, envelope: JSON.parse(reply.body), body: reply.body };
}

function postJson(origin: string, payload: unknown): Promise<{ readonly status: number; readonly body: string }> {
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

function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text");
  return block.text ?? "";
}

async function callError(started: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await started.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

/**
 * Rewrite only the readable message of a captured real exception, keeping the
 * same object and every structured field, as a changeable validator word.
 */
function rewordMessage(error: unknown): unknown {
  if (error instanceof Error) {
    Object.defineProperty(error, "message", { value: "Please revise.", configurable: true });
  }
  return error;
}

interface Wrapped {
  restore(): void;
}

/** Wrap one bound store method so a real rejection is rewired before it escapes. */
function wrapStore<K extends keyof McpHarness["store"]>(
  store: McpHarness["store"],
  method: K,
  rewrite: (error: unknown) => unknown = rewordMessage,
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

/** Replace one store method so every call rejects with the supplied error. */
function injectStore<K extends keyof McpHarness["store"]>(
  store: McpHarness["store"],
  method: K,
  error: unknown,
): Wrapped {
  const key = method as string;
  const record = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  record[key] = () => Promise.reject(error);
  return {
    restore(): void {
      delete record[key];
    },
  };
}

function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

describe("visibility refusals carry the supplied family and id", () => {
  it("D1: create_engagement for an absent client reports its structured diagnostic", async () => {
    await withHarness(async (started) => {
      await started.store.createClient({ name: "North" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      await assert.rejects(
        import("../src/ops-writes.ts").then(({ createEngagementOperation }) =>
          createEngagementOperation(started.store, { clientId: "client-77", name: "Build" }),
        ),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.equal(error.message, "Unknown client client-77.");
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "client", id: "client-77" });
          return true;
        },
      );
      const reply = await dispatch(started, "create_engagement", { clientId: "client-77", name: "Build" });
      assert.equal(reply.status, 404);
      assert.deepEqual(reply.envelope, { error: "Unknown client client-77." });
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
    });
  });

  it("create_project for an engagement hidden through its archived client keeps its identity", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      await started.store.setArchived("client", "client-1", true);
      const before = JSON.stringify(started.store.snapshot());
      const { createProjectOperation } = await import("../src/ops-writes.ts");
      await assert.rejects(
        createProjectOperation(started.store, { engagementId: "engagement-1", name: "Ghost" }),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "engagement", id: "engagement-1" });
          return true;
        },
      );
      const reply = await dispatch(started, "create_project", { engagementId: "engagement-1", name: "Ghost" });
      assert.equal(reply.status, 404);
      assert.deepEqual(reply.envelope, { error: "Unknown engagement engagement-1." });
      assert.equal(JSON.stringify(started.store.snapshot()), before);
    });
  });
});

describe("record operations keep their target identity under reworded prose", () => {
  it("D2: set_task_status, set_work_item_state and attach_transcript report Unknown <family> <id>.", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      await started.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Prepare" });
      await started.store.createItem({ clientId: "client-1", engagementId: "engagement-1", title: "Draft", kind: "decision" });
      await started.store.createMeeting({ clientId: "client-1", engagementId: "engagement-1", title: "Kickoff", date: "2026-12-18" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const task = wrapStore(started.store, "updateTask");
      const item = wrapStore(started.store, "updateItem");
      try {
        const cases: readonly [string, Record<string, unknown>, string][] = [
          ["set_task_status", { taskId: "task-99", status: "done" }, "Unknown task task-99."],
          ["set_work_item_state", { itemId: "item-99", state: "closed" }, "Unknown work item item-99."],
          ["attach_transcript", { meetingId: "meeting-99", text: "Notes" }, "Unknown meeting meeting-99."],
          ["set_task_status", { taskId: "task-99", status: "done" }, "Unknown task task-99."],
          ["set_work_item_state", { itemId: " item 99 ", state: "closed" }, "Unknown work item  item 99 ."],
        ];
        for (const [operation, args, wanted] of cases) {
          const reply = await dispatch(started, operation, args);
          assert.equal(reply.status, 404, `${operation} answers 404`);
          assert.equal((reply.envelope as Json)["error"], wanted, `${operation} names its family and id`);
        }
        assert.equal(await callError(started, "set_task_status", { taskId: "task-99", status: "done" }), "Unknown task task-99.");
        assert.equal(
          await callError(started, "set_work_item_state", { itemId: "item-99", state: "closed" }),
          "Unknown work item item-99.",
        );
        assert.equal(
          await callError(started, "attach_transcript", { meetingId: "meeting-99", text: "Notes" }),
          "Unknown meeting meeting-99.",
        );
      } finally {
        task.restore();
        item.restore();
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
    });
  });

  it("patch_task keeps the tagged 400 for an absent project and its exact supplied id", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      await started.store.createTask({ clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Plan" });
      const before = JSON.stringify(started.store.snapshot());
      const { patchTaskOperation } = await import("../src/ops-writes.ts");
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-1", projectId: "project-99" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, 'No project with id "project-99"');
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "project", id: "project-99" });
          return true;
        },
      );
      const http = await postJson(started.origin, { operation: "patch_task", arguments: { taskId: "task-1", projectId: "project-99" } });
      assert.equal(http.status, 400);
      assert.deepEqual(JSON.parse(http.body), { error: 'No project with id "project-99"' });
      assert.equal(JSON.stringify(started.store.snapshot()), before);
    });
  });
});

describe("time-entry mutations use the failed lookup's validated identity", () => {
  it("update_time_entry reports the captured record id whatever the message says, including odd ids", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wrapped = wrapStore(started.store, "updateTimeEntry");
      const odd = 'time-"q"\\x\nline';
      try {
        const reply = await dispatch(started, "update_time_entry", { timeEntryId: odd, description: "Changed" });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: `Unknown time entry ${odd}.` });
        const direct = await dispatch(started, "update_time_entry", { timeEntryId: "time-99", description: "Changed" });
        assert.equal(direct.status, 404);
        assert.deepEqual(direct.envelope, { error: "Unknown time entry time-99." });
        assert.equal(
          await callError(started, "update_time_entry", { timeEntryId: "time-99", description: "Changed" }),
          "Unknown time entry time-99.",
        );

        const unclassified = injectStore(
          started.store,
          "updateTimeEntry",
          new MissingRecordError("Not found."),
        );
        try {
          const reply = await dispatch(started, "update_time_entry", { timeEntryId: "time-99", description: "Changed" });
          assert.equal(reply.status, 404);
          assert.deepEqual(reply.envelope, { error: "Not found." });
        } finally {
          unclassified.restore();
        }
      } finally {
        wrapped.restore();
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
    });
  });

  it("D2: set_time_entries_invoice reports the second, rejected batch member and stamps nothing", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wrapped = wrapStore(started.store, "setTimeEntriesInvoice");
      try {
        const reply = await dispatch(started, "set_time_entries_invoice", {
          timeEntryIds: ["time-1", "time-99"],
          invoiceNumber: "DEMO-12",
        });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: "Unknown time entry time-99." });
        const quoted = 'time-9"\\\nq';
        const second = await dispatch(started, "set_time_entries_invoice", {
          timeEntryIds: ["time-1", quoted],
          invoiceNumber: "DEMO-12",
        });
        assert.equal(second.status, 404);
        assert.deepEqual(second.envelope, { error: `Unknown time entry ${quoted}.` });
        assert.equal(
          await callError(started, "set_time_entries_invoice", { timeEntryIds: ["time-1", "time-99"], invoiceNumber: "DEMO-12" }),
          "Unknown time entry time-99.",
        );
      } finally {
        wrapped.restore();
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
      assert.equal((started.store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1")?.invoiceNumber, "");
    });
  });

  it("D3: clear_time_entry_invoice reports the hidden entry and keeps its invoice number", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      await started.store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
      await started.store.setArchived("client", "client-1", true);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const wrapped = wrapStore(started.store, "clearTimeEntryInvoice");
      try {
        const reply = await dispatch(started, "clear_time_entry_invoice", { timeEntryId: "time-1" });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: "Unknown time entry time-1." });
        const http = await postJson(started.origin, { operation: "clear_time_entry_invoice", arguments: { timeEntryId: "time-1" } });
        assert.equal(http.status, 404);
        assert.deepEqual(JSON.parse(http.body), { error: "Unknown time entry time-1." });
        assert.equal(await callError(started, "clear_time_entry_invoice", { timeEntryId: "time-1" }), "Unknown time entry time-1.");
      } finally {
        wrapped.restore();
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);
      assert.equal((started.store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1")?.invoiceNumber, "DEMO-12");
    });
  });
});

describe("the generic fallback and the placement identity", () => {
  it("D1: start_timer names the missing project from its structured diagnostic", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      const before = JSON.stringify(started.store.snapshot());
      const wrapped = wrapStore(started.store, "startTimer");
      try {
        const reply = await dispatch(started, "start_timer", { projectId: "project-99" });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: "Unknown project project-99." });
        assert.equal(await callError(started, "start_timer", { projectId: "project-99" }), "Unknown project project-99.");
      } finally {
        wrapped.restore();
      }
      assert.equal(started.store.snapshot().runningTimer, null, "the timer slot stays empty");
      assert.equal(JSON.stringify(started.store.snapshot()), before);
    });
  });

  it("D4: an unclassified missing record stays the generic Not found., and other failures stay 500", async () => {
    await withHarness(async (started) => {
      await seedComplete(started.store);
      const before = JSON.stringify(started.store.snapshot());
      const injected = injectStore(
        started.store,
        "createClient",
        new MissingRecordError("Unknown client /tmp/private."),
      );
      try {
        const http = await postJson(started.origin, { operation: "create_client", arguments: { name: "North" } });
        assert.equal(http.status, 404);
        assert.equal(http.body, '{"error":"Not found."}');
        const direct = await dispatch(started, "create_client", { name: "North" });
        assert.equal(direct.status, 404);
        assert.deepEqual(direct.envelope, { error: "Not found." });
      } finally {
        injected.restore();
      }

      const unrelatedFamily = injectStore(
        started.store,
        "createProject",
        new MissingRecordError("Record unavailable", undefined, {
          kind: "missing_record",
          family: "client",
          id: "client-1",
        }),
      );
      try {
        const reply = await dispatch(started, "create_project", { engagementId: "engagement-1", name: "Ghost" });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: "Not found." });
      } finally {
        unrelatedFamily.restore();
      }

      const malformed = injectStore(
        started.store,
        "createProject",
        new MissingRecordError("Record unavailable", undefined, {
          kind: "missing_record",
          family: "engagement",
          id: "   ",
        }),
      );
      try {
        const reply = await dispatch(started, "create_project", { engagementId: "engagement-1", name: "Ghost" });
        assert.equal(reply.status, 404);
        assert.deepEqual(reply.envelope, { error: "Not found." });
      } finally {
        malformed.restore();
      }

      const boom = injectStore(started.store, "createClient", new Error("boom at /tmp/secret/workspace.json"));
      try {
        const reply = await dispatch(started, "create_client", { name: "Acme" });
        assert.equal(reply.status, 500);
        assert.deepEqual(reply.envelope, { error: "An unexpected error occurred." });
      } finally {
        boom.restore();
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before);
    });
  });

  it("keeps the synchronous read shape, the guarded pending write and the ordered ambiguity message", async () => {
    await withHarness(async (started) => {
      await seedSelection(started.store);
      const read = runOperation(started.store, () => new Date(), bytes("list_clients", {}));
      assert.equal("then" in (read as object), false, "a read settles synchronously");
      assert.equal((read as OpsReply).status, 200);

      const pending = runOperation(started.store, () => new Date(), bytes("create_client", { name: "Acme" }));
      assert.throws(() => (pending as OpsReply).status, /has not settled yet/);
      await pending;

      const ambiguous = await dispatch(started, "create_task", { clientId: "client-1", title: "Plan" });
      assert.equal(ambiguous.status, 400);
      assert.deepEqual(ambiguous.envelope, {
        error: "Choose an engagement for North (client-1) from Build (engagement-1), Support (engagement-2).",
      });
    });
  });
});
