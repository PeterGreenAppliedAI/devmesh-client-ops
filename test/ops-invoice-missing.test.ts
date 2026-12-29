/**
 * Structured missing-time-entry identity on the invoice mutations: the optional
 * `MissingRecordError.record` metadata, the store's missing and effectively
 * archived refusals, the operation layer's metadata-based `Unknown time entry
 * <id>.` translation, its generic fallback and the ordered retry of a refused
 * batch.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError as ModelMissingRecordError, ValidationError } from "../src/model.ts";
import { runOperation, type OpsReply } from "../src/ops-api.ts";
import {
  MissingRecordError as StoreMissingRecordError,
  openStore,
  type Snapshot,
  type Store,
} from "../src/store.ts";
import {
  REVIEW_IDS,
  openReviewWorkspace,
  reviewNow,
  seedComplete,
  type ReviewWorkspace,
} from "./fixtures/time-billing-review.ts";

const opened: ReviewWorkspace[] = [];
after(async () => {
  for (const ws of opened) await ws.close();
});

async function openWorkspace(): Promise<ReviewWorkspace> {
  const ws = await openReviewWorkspace("ops-invoice-missing-");
  opened.push(ws);
  return ws;
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

async function run(
  store: Store,
  operation: string,
  args: Record<string, unknown>,
): Promise<OpsReply> {
  return await runOperation(store, reviewNow, bytes(operation, args));
}

function workspaceBytes(ws: ReviewWorkspace): string {
  return readFileSync(join(ws.directory, "workspace.json"), "utf8");
}

function entryIn(snapshot: Snapshot, id: string): Snapshot["timeEntries"] extends readonly (infer E)[] | undefined
  ? E | undefined
  : never {
  return (snapshot.timeEntries ?? []).find((entry) => entry.id === id);
}

/** A narrow Store proxy that rejects only the selected invoice method. */
function rejectingStore(store: Store, method: string, error: unknown): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === method) return () => Promise.reject(error);
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Store;
}

function decoded(reply: OpsReply): unknown {
  return JSON.parse(reply.body) as unknown;
}

describe("MissingRecordError structured record identity", () => {
  it("keeps the one-argument form unchanged and stores an explicit record on the two-argument form", () => {
    const plain = new ModelMissingRecordError('No client with id "client-9"');
    assert.ok(plain instanceof Error);
    assert.ok(plain instanceof ModelMissingRecordError);
    assert.equal(plain.name, "MissingRecordError");
    assert.equal(plain.message, 'No client with id "client-9"');
    assert.equal(plain.record, undefined);

    const quoted = 'time-9"x';
    const structured = new ModelMissingRecordError("Record unavailable", {
      kind: "time entry",
      id: quoted,
    });
    assert.ok(structured instanceof ModelMissingRecordError);
    assert.equal(structured.name, "MissingRecordError");
    assert.equal(structured.message, "Record unavailable");
    assert.deepEqual(structured.record, { kind: "time entry", id: quoted });
    assert.equal(structured.record?.id, quoted);
  });

  it("keeps the model class identical through the store re-export", () => {
    assert.equal(StoreMissingRecordError, ModelMissingRecordError);
    const throughStore = new StoreMissingRecordError("Record unavailable", {
      kind: "time entry",
      id: "time-1",
    });
    assert.ok(throughStore instanceof ModelMissingRecordError);
    assert.deepEqual(throughStore.record, { kind: "time entry", id: "time-1" });
  });
});

describe("invoice refusals carry the missing time entry identity", () => {
  it("D1: names the missing batch member, leaves time-1 unbilled and returns the decoded 404", async () => {
    const ws = await openWorkspace();
    await seedComplete(ws.store);
    const before = ws.store.snapshot();
    const bytesBefore = workspaceBytes(ws);
    assert.equal(entryIn(before, "time-1")?.invoiceNumber, "");

    await assert.rejects(
      ws.store.setTimeEntriesInvoice(["time-1", "time-99"], "DEMO-12"),
      (error: unknown) => {
        assert.ok(error instanceof ModelMissingRecordError);
        assert.equal(error.message, 'No time entry with id "time-99"');
        assert.deepEqual(error.record, { kind: "time entry", id: "time-99" });
        return true;
      },
    );
    assert.deepEqual(ws.store.snapshot(), before);
    assert.equal(workspaceBytes(ws), bytesBefore);
    assert.equal(entryIn(ws.store.snapshot(), "time-1")?.invoiceNumber, "");

    const reply = await run(ws.store, "set_time_entries_invoice", {
      timeEntryIds: ["time-1", "time-99"],
      invoiceNumber: "DEMO-12",
    });
    assert.equal(reply.status, 404);
    assert.deepEqual(decoded(reply), { error: "Unknown time entry time-99." });
    assert.deepEqual(ws.store.snapshot(), before, "the refused batch commits nothing");
    assert.equal(workspaceBytes(ws), bytesBefore, "the refused batch leaves the committed document unchanged");
    assert.equal(entryIn(ws.store.snapshot(), "time-1")?.invoiceNumber, "");
  });

  it("D1: an unrelated missing lookup carries no record metadata", async () => {
    const ws = await openWorkspace();
    await seedComplete(ws.store);
    await assert.rejects(
      ws.store.updateClient("client-99", { name: "Ghost" }),
      (error: unknown) => {
        assert.ok(error instanceof ModelMissingRecordError);
        assert.equal(error.message, 'No client with id "client-99"');
        assert.equal(error.record, undefined);
        return true;
      },
    );
  });

  it("D2: the archived refusal carries time-1, returns the decoded 404 and reopening keeps the stamp", async () => {
    const ws = await openWorkspace();
    await seedComplete(ws.store);
    await ws.store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    await ws.store.setArchived("client", "client-1", true);
    const archivedSnapshot = ws.store.snapshot();
    const archivedBytes = workspaceBytes(ws);

    await assert.rejects(ws.store.clearTimeEntryInvoice("time-1"), (error: unknown) => {
      assert.ok(error instanceof ModelMissingRecordError);
      assert.equal(error.message, 'No time entry with id "time-1"');
      assert.deepEqual(error.record, { kind: "time entry", id: "time-1" });
      return true;
    });

    const reply = await run(ws.store, "clear_time_entry_invoice", { timeEntryId: "time-1" });
    assert.equal(reply.status, 404);
    assert.deepEqual(decoded(reply), { error: "Unknown time entry time-1." });
    assert.deepEqual(ws.store.snapshot(), archivedSnapshot, "the archived refusal leaves the snapshot unchanged");
    assert.equal(workspaceBytes(ws), archivedBytes, "the archived refusal leaves the file bytes unchanged");

    await ws.store.setArchived("client", "client-1", false);
    await ws.store.close();
    const reopened = await openStore(ws.directory, { now: reviewNow });
    try {
      assert.equal(entryIn(reopened.snapshot(), "time-1")?.invoiceNumber, "DEMO-12");
    } finally {
      await reopened.close();
    }
  });

  it("D4: refuses a batch with a missing member, retries in reversed order and clears only time-1", async () => {
    const ws = await openWorkspace();
    await seedComplete(ws.store);
    await ws.store.createTimeEntry({
      clientId: REVIEW_IDS.clientId,
      engagementId: REVIEW_IDS.engagementId,
      date: "2026-12-15",
      minutes: 30,
      kind: "prep",
      type: "billable",
      state: "confirmed",
      source: "manual",
      description: "Second pass",
    });
    assert.deepEqual(
      (ws.store.snapshot().timeEntries ?? []).map((entry) => entry.id),
      ["time-1", "time-2"],
    );
    const before = ws.store.snapshot();
    const bytesBefore = workspaceBytes(ws);

    const refused = await run(ws.store, "set_time_entries_invoice", {
      timeEntryIds: ["time-1", "time-99"],
      invoiceNumber: "DEMO-12",
    });
    assert.equal(refused.status, 404);
    assert.deepEqual(decoded(refused), { error: "Unknown time entry time-99." });
    assert.deepEqual(ws.store.snapshot(), before, "the refused batch commits nothing");
    assert.equal(workspaceBytes(ws), bytesBefore);

    const retried = await run(ws.store, "set_time_entries_invoice", {
      timeEntryIds: ["time-2", "time-1"],
      invoiceNumber: "DEMO-12",
    });
    assert.equal(retried.status, 200);
    const stamped = (decoded(retried) as { result: { timeEntries: Record<string, unknown>[] } }).result
      .timeEntries;
    assert.deepEqual(stamped.map((entry) => entry["id"]), ["time-2", "time-1"]);
    for (const row of stamped) assert.equal(row["invoiceNumber"], "DEMO-12");

    const cleared = await run(ws.store, "clear_time_entry_invoice", { timeEntryId: "time-1" });
    assert.equal(cleared.status, 200);
    const clearedEntry = (decoded(cleared) as { result: { timeEntry: Record<string, unknown> } }).result
      .timeEntry["invoiceNumber"];
    assert.equal(clearedEntry, "");

    const stored = ws.store.snapshot();
    assert.equal(entryIn(stored, "time-1")?.invoiceNumber, "");
    assert.equal(entryIn(stored, "time-2")?.invoiceNumber, "DEMO-12");
  });
});

describe("invoice failures translate from metadata, never from exception prose", () => {
  interface RefusalCase {
    readonly name: string;
    readonly error: unknown;
    readonly status: number;
    readonly message: string;
  }

  const cases: readonly RefusalCase[] = [
    {
      name: "structured metadata with changed prose",
      error: new ModelMissingRecordError("Record unavailable", { kind: "time entry", id: 'time-9"x' }),
      status: 404,
      message: 'Unknown time entry time-9"x.',
    },
    {
      name: "legacy message without metadata",
      error: new ModelMissingRecordError('No time entry with id "time-9"'),
      status: 404,
      message: "Not found.",
    },
    {
      name: "misleading already-formatted prose",
      error: new ModelMissingRecordError("Unknown client client-1."),
      status: 404,
      message: "Not found.",
    },
    {
      name: "wrong-kind metadata",
      error: new ModelMissingRecordError("Record unavailable", { kind: "client", id: "time-9" } as never),
      status: 404,
      message: "Not found.",
    },
    {
      name: "blank metadata id",
      error: new ModelMissingRecordError("Record unavailable", { kind: "time entry", id: "   " }),
      status: 404,
      message: "Not found.",
    },
    {
      name: "non-string metadata id",
      error: new ModelMissingRecordError("Record unavailable", { kind: "time entry", id: 9 } as never),
      status: 404,
      message: "Not found.",
    },
    {
      name: "non-object metadata",
      error: new ModelMissingRecordError("Record unavailable", "time-9" as never),
      status: 404,
      message: "Not found.",
    },
    {
      name: "ordinary validation",
      error: new ValidationError('Time entry "time-9" must be confirmed before it can be invoiced'),
      status: 400,
      message: 'Time entry "time-9" must be confirmed before it can be invoiced',
    },
    {
      name: "unexpected failure",
      error: new Error("boom at /tmp/secret/workspace.json"),
      status: 500,
      message: "An unexpected error occurred.",
    },
  ];

  it("D3: translates each classification for both invoice mutations", async () => {
    const ws = await openWorkspace();
    await seedComplete(ws.store);
    const mutations = [
      {
        operation: "set_time_entries_invoice",
        method: "setTimeEntriesInvoice",
        args: { timeEntryIds: ["time-1"], invoiceNumber: "DEMO-12" },
      },
      {
        operation: "clear_time_entry_invoice",
        method: "clearTimeEntryInvoice",
        args: { timeEntryId: "time-1" },
      },
    ] as const;

    for (const item of cases) {
      for (const mutation of mutations) {
        const proxy = rejectingStore(ws.store, mutation.method, item.error);
        const reply = await run(proxy, mutation.operation, mutation.args);
        const label = `${item.name} through ${mutation.operation}`;
        assert.equal(reply.status, item.status, label);
        assert.deepEqual(decoded(reply), { error: item.message }, label);
      }
    }
  });
});
