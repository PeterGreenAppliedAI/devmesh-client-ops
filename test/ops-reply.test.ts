/**
 * Direct coverage of the dispatcher's reply contract: a read or a pre-dispatch
 * refusal answers a plain synchronous `OpsReply`, a write answers an awaitable
 * `PromiseLike<OpsReply>` whose status and body exist only after its queued
 * mutation settles, and the declared union refuses direct field reads.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ops-reply-"));
  roots.push(dir);
  return dir;
}

const unreachable = (_bytes: Uint8Array): never => {
  throw new Error("unreachable");
};

// D1: compile-time coverage of the shared union.
export function d1CompileTimeChecks(bytes: Uint8Array): void {
  const reply: OpsOperationResult = runOperation(unreachable as unknown as Store, () => new Date(), bytes);
  // @ts-expect-error the pending member has no readable status before settlement
  void reply.status;
  // @ts-expect-error the pending member has no readable body before settlement
  void reply.body;
  void (async () => {
    const awaited: OpsReply = await reply;
    const status: number = awaited.status;
    const body: string = awaited.body;
    assert.equal(typeof status, "number");
    assert.equal(typeof body, "string");
  });
  if (!("then" in reply)) {
    const status: number = reply.status;
    const body: string = reply.body;
    assert.equal(typeof status, "number");
    assert.equal(typeof body, "string");
  }
  type Result = OpsOperationResult;
  const replyMember: Extract<Result, OpsReply> = { status: 200, body: "{}" };
  const pendingMember: Extract<Result, PromiseLike<OpsReply>> = Promise.resolve(replyMember);
  assert.ok(replyMember !== undefined && pendingMember !== undefined);
  type CommonKeys = keyof Extract<Result, OpsReply> & keyof Extract<Result, PromiseLike<OpsReply>>;
  const noCommonFields: [CommonKeys] extends [never] ? true : never = true;
  assert.ok(noCommonFields);
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

async function seeded(dir: string): Promise<Store> {
  const store = await openStore(dir);
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  return store;
}

describe("operations: the dispatcher's reply union", () => {
  it("D2: answers synchronous reads and pre-dispatch refusals as plain replies", async () => {
    const store = await openStore(tempDir());
    try {
      const listed = runOperation(store, () => new Date("2026-12-18T12:00:00.000Z"), bytes("list_clients", {}));
      assert.ok(!("then" in listed), "list_clients is a plain synchronous reply");
      assert.equal(listed.status, 200);
      assert.equal(listed.body, '{"result":{"clients":[]}}');

      const malformed = runOperation(store, () => new Date("2026-12-18T12:00:00.000Z"), new TextEncoder().encode("{"));
      assert.ok(!("then" in malformed), "a malformed envelope is a plain synchronous reply");
      assert.equal(malformed.status, 400);
      assert.equal(malformed.body, '{"error":"The request body is not valid JSON."}');
    } finally {
      await store.close();
    }
  });

  it("D3: answers a pending write with an awaitable reply that guards early reads", async () => {
    const store = await seeded(tempDir());
    try {
      const pending = runOperation(
        store,
        () => new Date("2026-12-18T12:00:00.000Z"),
        bytes("create_task", { engagementId: "engagement-1", title: "Plan" }),
      );
      assert.equal(typeof Reflect.get(pending, "then"), "function", "the pending reply is awaitable");
      for (const field of ["status", "body"] as const) {
        assert.throws(
          () => Reflect.get(pending, field),
          (error: unknown) =>
            error instanceof Error &&
            error.message === "The write operation has not settled yet; await the reply before reading it.",
          `${field} is guarded until the write settles`,
        );
      }
      const result = await pending;
      assert.equal(result.status, 200);
      const payload = JSON.parse(result.body) as { result: { task: { id: string; title: string } } };
      assert.equal(payload.result.task.id, "task-1");
      assert.equal(payload.result.task.title, "Plan");
      assert.deepEqual(
        store.snapshot().tasks.map((task) => task.id),
        ["task-1"],
        "the store holds exactly the one new task",
      );
    } finally {
      await store.close();
    }
  });

  it("D4: maps a rejecting write to a generic 500 and leaves the task collection empty", async () => {
    const store = await seeded(tempDir());
    try {
      const failing = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "createTask") {
            return () => Promise.reject(new Error("private workspace path"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const settled = await runOperation(
        failing,
        () => new Date("2026-12-18T12:00:00.000Z"),
        bytes("create_task", { engagementId: "engagement-1", title: "Plan" }),
      );
      assert.equal(settled.status, 500);
      assert.equal(settled.body, '{"error":"An unexpected error occurred."}');
      assert.equal(settled.body.includes("private workspace path"), false);
      assert.deepEqual(store.snapshot().tasks, [], "the task collection stays empty");
    } finally {
      await store.close();
    }
  });
});
