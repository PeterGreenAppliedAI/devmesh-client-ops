/**
 * The shared duration and hourly-rate limits through the real JSON endpoint and
 * the MCP bridge: D1 and D3, the exact refusal text, the successful projections,
 * the excessive finite rate, the maximum-safe minutes, inherited pricing, zero
 * overrides and representative state, kind and billing-type variations.
 */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";
import { MAX_HOURLY_RATE, MAX_WORKED_MINUTES } from "../src/time-limits.ts";
import type { McpHarness } from "./mcp-harness.ts";
import { startHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

const roots: string[] = [];
const harnesses: McpHarness[] = [];
after(async () => {
  for (const harness of harnesses) await harness.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** One real JSON request to the configured loopback origin. */
function send(origin: string, args: OpsArguments): Promise<Reply> {
  const url = new URL(origin);
  const body = JSON.stringify({ operation: args.operation, arguments: args.arguments });
  const headers: Record<string, string | number> = {
    host: url.host,
    origin,
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "POST", path: "/api/ops", headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

interface OpsArguments {
  readonly operation: string;
  readonly arguments: Record<string, unknown>;
}

/** The one text block of an MCP tool result. */
function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0]!;
  assert.equal(block.type, "text");
  return block.text ?? "";
}

/** The parsed result value of one successful MCP tool call. */
function resultOf(outcome: unknown): Json {
  return JSON.parse(singleText(outcome)) as Json;
}

/** Seed the one client with a single engagement and short name. */
async function seeded(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring", hourlyRate: 100, roundingRule: "quarter_hour" });
}

/** The default D1/D3 argument shape for engagement-1 on 2026-12-22. */
function createArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    engagementId: "engagement-1",
    date: "2026-12-22",
    minutes: 30,
    kind: "build",
    description: "Planning",
    ...overrides,
  };
}

/** The stored time entries read back from the committed document. */
function savedEntries(dir: string): Json[] {
  return (JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")) as { timeEntries: Json[] }).timeEntries;
}

describe("shared limits through POST /api/ops and the MCP bridge", () => {
  it("D1: refuses rate 200 above the ceiling as HTTP 400 and MCP error, then stores the valid create", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    await seeded(harness.store);
    await harness.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const before = readFileSync(join(harness.directory, "workspace.json"), "utf8");
    const snapshotBefore = JSON.stringify(harness.store.snapshot());
    const refusal = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";

    const httpReply = await send(harness.origin, {
      operation: "create_time_entry",
      arguments: createArgs({ rate: 200 }),
    });
    assert.equal(httpReply.status, 400, "the JSON endpoint answers 400");
    assert.deepEqual(JSON.parse(httpReply.body), { error: refusal }, "the JSON error carries the shared refusal text");

    const mcpOutcome = await harness.client.callTool({ name: "create_time_entry", arguments: createArgs({ rate: 200 }) });
    assert.equal(mcpOutcome.isError, true, "the MCP tool result is an error");
    assert.equal(singleText(mcpOutcome), refusal, "the MCP error carries the shared refusal text");
    assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8"), before, "no byte is committed");
    assert.equal(JSON.stringify(harness.store.snapshot()), snapshotBefore, "the snapshot is unchanged");
    assert.equal(savedEntries(harness.directory).length, 0, "the ledger stays empty");

    const valid = await harness.client.callTool({ name: "create_time_entry", arguments: createArgs({ rate: 150 }) });
    assert.notEqual(valid.isError, true, "a rate at the inclusive custom ceiling is accepted");
    const entry = resultOf(valid)["timeEntry"] as Json;
    assert.equal(entry["id"], "time-1", "the next valid create receives time-1");
    assert.equal(entry["rate"], 150);
    assert.equal(entry["state"], "draft", "an omitted state keeps the draft default");
  });

  it("D3: refuses 1441 minutes with the shared duration message and stores 1440 minutes at rate 10000", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    await seeded(harness.store);
    const before = readFileSync(join(harness.directory, "workspace.json"), "utf8");
    const refusal = `Enter 1 to ${MAX_WORKED_MINUTES} whole minutes (24 hours maximum).`;
    const args = createArgs({ minutes: 1441, rate: 10000, description: "Workshop" });

    const httpReply = await send(harness.origin, { operation: "create_time_entry", arguments: args });
    assert.equal(httpReply.status, 400, "the JSON endpoint refuses the duration");
    assert.deepEqual(JSON.parse(httpReply.body), { error: refusal });

    const mcpOutcome = await harness.client.callTool({ name: "create_time_entry", arguments: args });
    assert.equal(mcpOutcome.isError, true, "the MCP result is an error");
    assert.equal(singleText(mcpOutcome), refusal);
    assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8"), before, "no byte is committed");
    assert.equal(savedEntries(harness.directory).length, 0, "the ledger stays empty");

    const valid = await harness.client.callTool({
      name: "create_time_entry",
      arguments: { ...args, minutes: 1440 },
    });
    assert.notEqual(valid.isError, true, "1440 minutes is the inclusive maximum");
    const entry = resultOf(valid)["timeEntry"] as Json;
    assert.equal(entry["id"], "time-1");
    assert.equal(entry["source"], "assistant");
    assert.equal(entry["state"], "draft");
    assert.equal(entry["minutes"], 1440);
    assert.equal(entry["rate"], 10000);
    assert.equal(entry["amount"], 240000, "24 hours at $10,000.00 is $240,000.00");
    assert.equal(savedEntries(harness.directory).length, 1, "exactly one assistant draft is stored");
  });

  it("refuses excessive finite rates, the maximum-safe minutes and an above-ceiling inherited price", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    await seeded(harness.store);
    const before = readFileSync(join(harness.directory, "workspace.json"), "utf8");
    const rateRefusal = "Enter an hourly rate from $0.00 to $10,000.00.";
    const minuteRefusal = `Enter 1 to ${MAX_WORKED_MINUTES} whole minutes (24 hours maximum).`;

    const excessive = await send(harness.origin, {
      operation: "create_time_entry",
      arguments: createArgs({ rate: 1e300 }),
    });
    assert.equal(excessive.status, 400);
    assert.deepEqual(JSON.parse(excessive.body), { error: rateRefusal }, "a finite rate above the ceiling is refused");

    const maxSafe = await harness.client.callTool({
      name: "create_time_entry",
      arguments: createArgs({ minutes: Number.MAX_SAFE_INTEGER }),
    });
    assert.equal(maxSafe.isError, true);
    assert.equal(singleText(maxSafe), minuteRefusal, "the maximum safe integer exceeds the duration ceiling");

    assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8"), before, "the refusals write nothing");

    // Every kind and billing type accepts an explicit zero and an inherited price.
    const kinds = ["meeting", "build", "prep", "research", "admin"] as const;
    const types = ["billable", "bd", "learning", "admin_time"] as const;
    for (let index = 0; index < kinds.length; index += 1) {
      const outcome = await harness.client.callTool({
        name: "create_time_entry",
        arguments: createArgs({
          kind: kinds[index],
          type: types[index % types.length],
          rate: 0,
          state: index % 2 === 0 ? "confirmed" : "draft",
          description: `Row ${index}`,
        }),
      });
      assert.notEqual(outcome.isError, true, `${kinds[index]} is accepted at zero`);
      const entry = resultOf(outcome)["timeEntry"] as Json;
      assert.equal(entry["kind"], kinds[index]);
      assert.equal(entry["type"], types[index % types.length]);
      assert.equal(entry["rate"], 0, "zero keeps an unpaid entry");
      assert.equal(entry["amount"], 0);
      assert.equal(entry["state"], index % 2 === 0 ? "confirmed" : "draft");
    }
    const inherited = await harness.client.callTool({
      name: "create_time_entry",
      arguments: { engagementId: "engagement-1", date: "2026-12-22", minutes: 60, kind: "research", description: "Inherited" },
    });
    assert.notEqual(inherited.isError, true, "an omitted rate inherits the engagement's 100");
    const inheritedEntry = resultOf(inherited)["timeEntry"] as Json;
    assert.equal(inheritedEntry["rate"], 100);
    assert.equal(inheritedEntry["amount"], 100);
    assert.equal(savedEntries(harness.directory).length, kinds.length + 1);
  });

  it("discovers the limit descriptions while the create schema stays closed and unchanged", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const listed = await harness.client.listTools();
    const tools = listed.tools.filter((candidate) => candidate.name === "create_time_entry");
    assert.equal(tools.length, 1, "the catalogue advertises create_time_entry");
    const tool = tools[0]!;
    const description = tool.description ?? "";
    assert.match(description, new RegExp(`from 1 to ${MAX_WORKED_MINUTES} \\(24 hours maximum\\)`));
    assert.match(description, new RegExp(`\\$${MAX_HOURLY_RATE}\\.00 ceiling`));
    assert.match(description, /zero keeps an unpaid entry/);
    assert.match(description, /configured lowest and highest hourly rates/);
    assert.match(description, /guidance to correct it or enter an override/);
    const properties = tool.inputSchema.properties as Record<string, { readonly type: string; readonly description: string }>;
    assert.equal(properties["minutes"]!.type, "number");
    assert.match(properties["minutes"]!.description, new RegExp(`1 to ${MAX_WORKED_MINUTES}`));
    assert.equal(properties["rate"]!.type, "number");
    assert.match(properties["rate"]!.description, new RegExp(`\\$${MAX_HOURLY_RATE}\\.00`));
    assert.match(properties["rate"]!.description, /zero is kept/);
    assert.deepEqual(tool.inputSchema.required, ["date", "minutes", "kind", "description"]);
    assert.equal(tool.inputSchema.additionalProperties, false, "the schema stays closed");
    assert.deepEqual(Object.keys(properties).sort(), [
      "clientId",
      "date",
      "description",
      "engagementId",
      "kind",
      "minutes",
      "projectId",
      "rate",
      "state",
      "type",
    ]);
  });
});

describe("shared ceiling on an inherited historical rate through the JSON endpoint", () => {
  it("refuses the copied price with its guidance and leaves the committed bytes unchanged", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ops-time-limits-"));
    roots.push(directory);
    const document = {
      schemaVersion: 7,
      clients: [
        { id: "client-1", name: "Northwind", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Legacy", objectives: "", status: "active", hourlyRate: 20000, roundingRule: "none" },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      transcripts: [],
      activity: [{ id: 1, at: "2026-12-18T12:00:00.000Z", action: "create", targetKind: "engagement", targetId: "engagement-1" }],
      nextActivityId: 2,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
      timeEntries: [],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 2, timeEntries: 1 },
    };
    const text = `${JSON.stringify(document, null, 2)}\n`;
    writeFileSync(join(directory, "workspace.json"), text, "utf8");
    const store = await openStore(directory);
    try {
      const { startServer } = await import("../src/server.ts");
      const { registerRoutes } = await import("../src/index.ts");
      const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
      try {
        const refusal = await send(server.origin, {
          operation: "create_time_entry",
          arguments: createArgs({ description: "Inherited ceiling" }),
        });
        assert.equal(refusal.status, 400, "an inherited price above the absolute ceiling is refused");
        assert.deepEqual(JSON.parse(refusal.body), {
          error: "Enter an hourly rate from $0.00 to $10,000.00. Correct the inherited rate or enter an override.",
        });
        assert.equal(readFileSync(join(directory, "workspace.json"), "utf8"), text, "no byte is committed");
        const overridden = await send(server.origin, {
          operation: "create_time_entry",
          arguments: createArgs({ description: "Inherited ceiling", rate: 80 }),
        });
        assert.equal(overridden.status, 200, "an explicit override under the ceiling succeeds");
        assert.equal((JSON.parse(overridden.body) as { result: { timeEntry: Json } }).result.timeEntry["rate"], 80);
      } finally {
        await server.close();
      }
    } finally {
      await store.close();
    }
  });
});

describe("shared limits through update_time_entry on the JSON endpoint and the MCP bridge", () => {
  /** Seed time-1 at $80 for 30 minutes under the 50 to 150 bounds. */
  async function seededDraft(harness: McpHarness): Promise<void> {
    await seeded(harness.store);
    await harness.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    await harness.store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-22",
      minutes: 30,
      kind: "build",
      description: "Planning",
      source: "assistant",
      rate: 80,
    });
  }

  /** The stored time-1 record read back from the committed document. */
  function entryOf(dir: string): Json {
    return savedEntries(dir).find((entry) => entry["id"] === "time-1") as Json;
  }

  it("D3: refuses rate 200 with the shared range, then stores 1440 minutes at zero with amount 0", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    await seededDraft(harness);
    const before = readFileSync(join(harness.directory, "workspace.json"), "utf8");
    const snapshotBefore = JSON.stringify(harness.store.snapshot());
    const rateRefusal = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";
    const minuteRefusal = `Enter 1 to ${MAX_WORKED_MINUTES} whole minutes (24 hours maximum).`;

    const args = { timeEntryId: "time-1", rate: 200, state: "confirmed" };
    const httpReply = await send(harness.origin, { operation: "update_time_entry", arguments: args });
    assert.equal(httpReply.status, 400, "the JSON endpoint refuses the excessive price");
    assert.deepEqual(JSON.parse(httpReply.body), { error: rateRefusal });

    const mcpOutcome = await harness.client.callTool({ name: "update_time_entry", arguments: args });
    assert.equal(mcpOutcome.isError, true, "the MCP result is an error");
    assert.equal(singleText(mcpOutcome), rateRefusal, "the MCP error carries the same shared refusal text");
    assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8"), before, "no byte is committed");
    assert.equal(JSON.stringify(harness.store.snapshot()), snapshotBefore, "the snapshot, activity and counters are unchanged");
    assert.equal(entryOf(harness.directory)["rate"], 80, "the stored rate stays 80");
    assert.equal(entryOf(harness.directory)["state"], "draft", "the stored draft state is unchanged");

    const excessiveMinutes = { timeEntryId: "time-1", minutes: 1441 };
    const minutesReply = await send(harness.origin, { operation: "update_time_entry", arguments: excessiveMinutes });
    assert.equal(minutesReply.status, 400);
    assert.deepEqual(JSON.parse(minutesReply.body), { error: minuteRefusal });
    const minutesMcp = await harness.client.callTool({ name: "update_time_entry", arguments: excessiveMinutes });
    assert.equal(minutesMcp.isError, true);
    assert.equal(singleText(minutesMcp), minuteRefusal);
    assert.equal(readFileSync(join(harness.directory, "workspace.json"), "utf8"), before, "the duration refusal writes nothing");
    assert.equal(entryOf(harness.directory)["minutes"], 30);

    const valid = await harness.client.callTool({
      name: "update_time_entry",
      arguments: { timeEntryId: "time-1", minutes: 1440, rate: 0, state: "confirmed" },
    });
    assert.notEqual(valid.isError, true, "1440 minutes at zero is accepted");
    const entry = resultOf(valid)["timeEntry"] as Json;
    assert.equal(entry["minutes"], 1440);
    assert.equal(entry["rate"], 0, "zero stores an unpaid entry");
    assert.equal(entry["amount"], 0, "the zero-amount projection is returned");
    assert.equal(entry["state"], "confirmed");
    assert.equal(savedEntries(harness.directory).length, 1, "no extra entry is created");
  });

  it("preserves omitted minutes and pricing exactly", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    await seededDraft(harness);
    const outcome = await harness.client.callTool({
      name: "update_time_entry",
      arguments: { timeEntryId: "time-1", description: "Renamed" },
    });
    assert.notEqual(outcome.isError, true, "an unrelated edit is accepted");
    const entry = resultOf(outcome)["timeEntry"] as Json;
    assert.equal(entry["minutes"], 30, "omitted minutes keep the stored duration");
    assert.equal(entry["rate"], 80, "omitted pricing keeps the stored rate");
    assert.equal(entry["description"], "Renamed");
    assert.equal(savedEntries(harness.directory).length, 1, "no extra entry is created");
  });

  it("advertises the limit descriptions while the update schema stays closed and unchanged", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const listed = await harness.client.listTools();
    const tools = listed.tools.filter((candidate) => candidate.name === "update_time_entry");
    assert.equal(tools.length, 1, "the catalogue advertises update_time_entry");
    const tool = tools[0]!;
    const description = tool.description ?? "";
    assert.match(description, new RegExp(`from 1 to ${MAX_WORKED_MINUTES}, 24 hours maximum`));
    assert.match(description, new RegExp(`\\$${MAX_HOURLY_RATE}\\.00 ceiling`));
    assert.match(description, /configured lowest and highest hourly rates/);
    assert.match(description, /zero is kept for unpaid work/);
    assert.match(description, /Omitted fields keep their stored value/);
    const properties = tool.inputSchema.properties as Record<string, { readonly type: string; readonly description: string }>;
    assert.equal(properties["minutes"]!.type, "number");
    assert.match(properties["minutes"]!.description, new RegExp(`1 to ${MAX_WORKED_MINUTES}`));
    assert.match(properties["minutes"]!.description, /omitting minutes keeps the stored duration/);
    assert.equal(properties["rate"]!.type, "number");
    assert.match(properties["rate"]!.description, new RegExp(`\\$${MAX_HOURLY_RATE}\\.00`));
    assert.match(properties["rate"]!.description, /zero is kept for unpaid work/);
    assert.match(properties["rate"]!.description, /Omit rate to preserve/);
    assert.deepEqual(tool.inputSchema.required, ["timeEntryId"]);
    assert.equal(tool.inputSchema.additionalProperties, false, "the schema stays closed");
    assert.deepEqual(Object.keys(properties).sort(), [
      "date",
      "description",
      "kind",
      "minutes",
      "rate",
      "state",
      "timeEntryId",
      "type",
    ]);
  });
});
