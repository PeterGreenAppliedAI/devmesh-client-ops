/**
 * The three invoice operations of the loopback JSON endpoint and the shared MCP
 * catalogue: `build_invoice_memo`, `set_time_entries_invoice` and
 * `clear_time_entry_invoice`.
 *
 * Each scenario runs against `test/mcp-harness.ts`: a temporary on-disk store,
 * the real loopback route table and the SDK client connected to the child stdio
 * bridge. D1 builds the exact memo over one confirmed entry and leaves it
 * unbilled; D2 and D3 cover discovery, the atomic batch refusal on a draft, the
 * successful stamp, the clear and the unbilled query. The remaining scenarios
 * cover refused argument shapes, conflicting invoices, missing prefix settings,
 * reversed request order, missing targets and a retry in the same session after
 * a refusal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsReply } from "../src/ops-api.ts";
import type { Store } from "../src/store.ts";
import type { McpHarness } from "./mcp-harness.ts";
import { startHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

interface RawReply {
  readonly status: number;
  readonly body: string;
}

/** POST one raw JSON body to `/api/ops` with the canonical Origin. */
function postRaw(origin: string, payload: string): Promise<RawReply> {
  const url = new URL(origin);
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
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function postJson(origin: string, payload: unknown): Promise<RawReply> {
  return postRaw(origin, JSON.stringify(payload));
}

async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

async function callText(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return singleText(outcome);
}

async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

function committed(harness: McpHarness): string {
  return readFileSync(join(harness.directory, "workspace.json"), "utf8");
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

/** North / Build / Launch priced at $100 with quarter-hour rounding and prefix DEMO. */
async function seedPriced(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Build",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO" });
}

const SCOPE = {
  client: { id: "client-1", name: "North" },
  engagement: { id: "engagement-1", name: "Build" },
  project: { id: "project-1", name: "Launch" },
};

const MEMO_12 =
  "Invoice DEMO-12, period 12/14 to 12/14\n" +
  "12/14 North: Plan, 0.75 hrs $100 $75\n" +
  "North: 0.75 hrs $75\n" +
  "Total: 0.75 hrs $75";

describe("operations: invoice discovery", () => {
  it("advertises the three tools with closed schemas and a string-array items declaration", async () => {
    await withHarness(async (started) => {
      const listed = await started.client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Property = {
        readonly type: string;
        readonly description: string;
        readonly items?: { readonly type: string };
      };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schemaOf = (name: string): { readonly tool: (typeof listed.tools)[number]; readonly schema: Schema } => {
        const tool = byName.get(name);
        assert.ok(tool !== undefined, `the tool list includes ${name}`);
        const schema = tool.inputSchema as unknown as Schema;
        assert.equal(schema.type, "object");
        assert.equal(schema.additionalProperties, false);
        return { tool, schema };
      };

      const memo = schemaOf("build_invoice_memo");
      assert.deepEqual(Object.keys(memo.schema.properties), ["invoiceNumber", "from", "to"]);
      assert.deepEqual([...memo.schema.required], ["invoiceNumber", "from", "to"]);
      for (const key of ["invoiceNumber", "from", "to"]) {
        assert.equal(memo.schema.properties[key].type, "string", `build_invoice_memo ${key} is a string`);
        assert.equal("items" in memo.schema.properties[key], false, `scalar ${key} carries no items`);
      }
      const memoText = JSON.stringify(memo.tool);
      for (const word of ["prefix", "inclusive", "YYYY-MM-DD", "unbilled", "unpriced", "Total"]) {
        assert.ok(memoText.includes(word), `build_invoice_memo discovery names ${word}`);
      }

      const stamp = schemaOf("set_time_entries_invoice");
      assert.deepEqual(Object.keys(stamp.schema.properties), ["timeEntryIds", "invoiceNumber"]);
      assert.deepEqual([...stamp.schema.required], ["timeEntryIds", "invoiceNumber"]);
      assert.equal(stamp.schema.properties.timeEntryIds.type, "array");
      assert.deepEqual(stamp.schema.properties.timeEntryIds.items, { type: "string" });
      assert.equal(stamp.schema.properties.invoiceNumber.type, "string");
      const stampText = JSON.stringify(stamp.tool);
      for (const word of ["array", "nonempty", "distinct", "atomic", "confirmed", "prefix", "request order"]) {
        assert.ok(stampText.includes(word), `set_time_entries_invoice discovery names ${word}`);
      }

      const clear = schemaOf("clear_time_entry_invoice");
      assert.deepEqual(Object.keys(clear.schema.properties), ["timeEntryId"]);
      assert.deepEqual([...clear.schema.required], ["timeEntryId"]);
      assert.equal(clear.schema.properties.timeEntryId.type, "string");
      assert.equal("items" in clear.schema.properties.timeEntryId, false);
      const clearText = JSON.stringify(clear.tool);
      for (const word of ["empty string", "atomic", "timeEntryId", "404"]) {
        assert.ok(clearText.includes(word), `clear_time_entry_invoice discovery names ${word}`);
      }
    });
  });
});

describe("operations: invoice D1 — memo preview leaves every entry unbilled", () => {
  it("returns the exact memo text for DEMO and the single-day period, writing nothing", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const created = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-14",
            minutes: 45,
            kind: "prep",
            description: "Plan",
            state: "confirmed",
          })
        )["timeEntry"],
      );
      assert.equal(created["id"], "time-1");
      const before = committed(started);
      const snapshotBefore = JSON.stringify(started.store.snapshot());

      const preview = await callJson(started, "build_invoice_memo", {
        invoiceNumber: "12",
        from: "2026-12-14",
        to: "2026-12-14",
      });
      assert.deepEqual(Object.keys(preview), ["text"]);
      assert.equal(preview["text"], MEMO_12);

      const http = await postJson(started.origin, {
        operation: "build_invoice_memo",
        arguments: { invoiceNumber: "12", from: "2026-12-14", to: "2026-12-14" },
      });
      assert.equal(http.status, 200);
      assert.deepEqual(JSON.parse(http.body), { result: { text: MEMO_12 } });

      const direct: OpsReply = runOperation(
        started.store,
        () => new Date(2026, 11, 14, 12),
        new TextEncoder().encode(
          JSON.stringify({
            operation: "build_invoice_memo",
            arguments: { invoiceNumber: "12", from: "2026-12-14", to: "2026-12-14" },
          }),
        ),
      );
      assert.equal(typeof (direct as unknown as { then?: unknown }).then, "undefined", "a read is a plain synchronous reply");
      assert.equal(direct.status, 200);
      assert.deepEqual(JSON.parse(direct.body), { result: { text: MEMO_12 } });

      assert.equal(committed(started), before, "the preview leaves the committed document unchanged");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "the preview leaves the snapshot unchanged");
      const stored = started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1");
      assert.equal(stored?.invoiceNumber, "", "the previewed entry stays unbilled");
    });
  });
});

describe("operations: invoice D2 and D3 — atomic stamp, clear and unbilled query", () => {
  it("refuses a draft in the batch leaving time-1 unbilled, stamps both once confirmed and clears time-1", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const one = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-14",
            minutes: 45,
            kind: "prep",
            description: "Plan",
            state: "confirmed",
          })
        )["timeEntry"],
      );
      assert.equal(one["id"], "time-1");
      const two = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-15",
            minutes: 30,
            kind: "prep",
            description: "Review",
          })
        )["timeEntry"],
      );
      assert.equal(two["id"], "time-2");
      assert.equal(two["state"], "draft");

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const refusal = await callError(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-1", "time-2"],
        invoiceNumber: "DEMO-12",
      });
      assert.match(refusal, /time-2/);
      assert.equal(refusal.includes("must be confirmed before it can be invoiced"), true);
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "the refused batch commits nothing");
      assert.equal(committed(started), documentBefore, "the refused batch leaves the committed document unchanged");
      assert.equal(
        started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1")?.invoiceNumber,
        "",
        "time-1 stays unbilled after the refusal",
      );

      await callJson(started, "update_time_entry", { timeEntryId: "time-2", state: "confirmed" });

      const stamped = await callJson(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-1", "time-2"],
        invoiceNumber: "DEMO-12",
      });
      const entries = stamped["timeEntries"] as Json[];
      assert.deepEqual(entries.map((entry) => entry["id"]), ["time-1", "time-2"]);
      for (const entry of entries) assert.equal(entry["invoiceNumber"], "DEMO-12");
      assert.deepEqual(entries[0]["scope"], SCOPE);
      assert.equal(entries[0]["hours"], 0.75);
      assert.equal(entries[0]["amount"], 75);
      assert.equal(entries[1]["hours"], 0.5);

      const unbilledAfterStamp = await callJson(started, "list_time_entries", { unbilledOnly: true });
      assert.deepEqual(unbilledAfterStamp["entries"], []);

      const cleared = await callJson(started, "clear_time_entry_invoice", { timeEntryId: "time-1" });
      const clearedEntry = obj(cleared["timeEntry"]);
      assert.equal(clearedEntry["id"], "time-1");
      assert.equal(clearedEntry["invoiceNumber"], "");
      assert.deepEqual(clearedEntry["scope"], SCOPE);

      const unbilled = await callJson(started, "list_time_entries", { unbilledOnly: true });
      assert.deepEqual((unbilled["entries"] as Json[]).map((entry) => entry["id"]), ["time-1"]);
    });
  });
});

describe("operations: invoice refusals, validation and atomicity through the live bridge", () => {
  it("refuses scalar, empty, duplicate, blank and non-string ids and leaves the committed state unchanged", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const created = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-14",
            minutes: 45,
            kind: "prep",
            description: "Plan",
            state: "confirmed",
          })
        )["timeEntry"],
      );
      assert.equal(created["id"], "time-1");
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      assert.equal(
        await callError(started, "set_time_entries_invoice", { timeEntryIds: "time-1", invoiceNumber: "DEMO-12" }),
        "Argument timeEntryIds must be an array of strings.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", { timeEntryIds: [], invoiceNumber: "DEMO-12" }),
        "Argument timeEntryIds must not be an empty array.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", {
          timeEntryIds: ["time-1", "time-1"],
          invoiceNumber: "DEMO-12",
        }),
        'Argument timeEntryIds repeats "time-1".',
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", { timeEntryIds: ["   "], invoiceNumber: "DEMO-12" }),
        "Argument timeEntryIds must not contain a blank value.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", { timeEntryIds: [1], invoiceNumber: "DEMO-12" }),
        "Argument timeEntryIds must contain only string values.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", { timeEntryIds: ["time-1"], invoiceNumber: "   " }),
        "Argument invoiceNumber must not be blank.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", {
          timeEntryIds: ["time-1"],
          invoiceNumber: "DEMO-12",
          archive: true,
        }),
        "Unknown argument: archive.",
      );
      assert.equal(
        await callError(started, "set_time_entries_invoice", { invoiceNumber: "DEMO-12" }),
        "Missing argument: timeEntryIds.",
      );

      const http = await postJson(started.origin, {
        operation: "set_time_entries_invoice",
        arguments: { timeEntryIds: { first: "time-1" }, invoiceNumber: "DEMO-12" },
      });
      assert.equal(http.status, 400);
      assert.deepEqual(JSON.parse(http.body), { error: "Argument timeEntryIds must be an array of strings." });

      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the committed document unchanged");
    });
  });

  it("refuses a conflicting invoice, a missing prefix and a missing target and succeeds after a retry", async () => {
    await withHarness(async (started) => {
      await started.store.createClient({ name: "North" });
      await started.store.createEngagement({
        clientId: "client-1",
        name: "Build",
        hourlyRate: 100,
        roundingRule: "quarter_hour",
      });
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      await callJson(started, "create_time_entry", {
        projectId: "project-1",
        date: "2026-12-14",
        minutes: 45,
        kind: "prep",
        description: "Plan",
        state: "confirmed",
      });
      await callJson(started, "create_time_entry", {
        projectId: "project-1",
        date: "2026-12-15",
        minutes: 30,
        kind: "prep",
        description: "Review",
        state: "confirmed",
      });

      // The store's settings object exists but carries the default empty prefix,
      // so the preview refuses the missing prefix with a readable reason.
      const missingPrefix = await callError(started, "build_invoice_memo", {
        invoiceNumber: "12",
        from: "2026-12-14",
        to: "2026-12-15",
      });
      assert.match(missingPrefix, /invoice_prefix/);

      await started.store.updateTimeSettings({ invoice_prefix: "DEMO" });
      await callJson(started, "set_time_entries_invoice", { timeEntryIds: ["time-2"], invoiceNumber: "DEMO-11" });
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const conflict = await callError(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-1", "time-2"],
        invoiceNumber: "DEMO-12",
      });
      assert.match(conflict, /time-2/);
      assert.match(conflict, /DEMO-11/);
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "the conflicting batch commits nothing");
      assert.equal(committed(started), documentBefore, "the conflicting batch leaves the document unchanged");
      assert.equal(started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1")?.invoiceNumber, "");

      const missing = await callError(started, "clear_time_entry_invoice", { timeEntryId: "time-99" });
      assert.equal(missing, "Unknown time entry time-99.");
      const http = await postJson(started.origin, {
        operation: "clear_time_entry_invoice",
        arguments: { timeEntryId: "time-99" },
      });
      assert.equal(http.status, 404);
      assert.deepEqual(JSON.parse(http.body), { error: "Unknown time entry time-99." });

      const missingBatch = await callError(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-1", "time-99"],
        invoiceNumber: "DEMO-12",
      });
      assert.equal(missingBatch, "Unknown time entry time-99.");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "a missing id leaves the batch uncommitted");

      // A refused write in the same session is followed by a successful retry:
      // clearing time-2 drops its DEMO-11 stamp and the reversed batch then
      // succeeds, returning the entries in the requested order.
      const cleared = obj((await callJson(started, "clear_time_entry_invoice", { timeEntryId: "time-2" }))["timeEntry"]);
      assert.equal(cleared["invoiceNumber"], "");
      const reversed = await callJson(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-2", "time-1"],
        invoiceNumber: "DEMO-12",
      });
      const stamped = reversed["timeEntries"] as Json[];
      assert.deepEqual(stamped.map((entry) => entry["id"]), ["time-2", "time-1"]);
      for (const entry of stamped) assert.equal(entry["invoiceNumber"], "DEMO-12");
      assert.equal(started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1")?.invoiceNumber, "DEMO-12");
      assert.equal(started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-2")?.invoiceNumber, "DEMO-12");
    });
  });
});
