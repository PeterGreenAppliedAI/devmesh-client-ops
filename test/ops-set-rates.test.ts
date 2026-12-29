/**
 * The `set_client_rate` and `set_engagement_rate` operations of the loopback
 * JSON endpoint and the MCP bridge: two closed rate setters that edit only the
 * hierarchy record's own hourly rate, capture the predecessor inside the
 * store's queue turn, reuse the shared pricing validation and detail
 * projections and report only actual stored own-rate changes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { findOperation } from "../src/ops-tools.ts";
import { ValidationError } from "../src/model.ts";
import {
  setClientRateOperation,
  setEngagementRateOperation,
} from "../src/ops-writes.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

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

function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

async function withStoreClock(run: (started: McpHarness) => Promise<void>): Promise<void> {
  const started = await startHarness({ storeNow: () => new Date(2026, 11, 20, 12) });
  opened.push(started);
  try {
    await run(started);
  } finally {
    await started.close();
  }
}

/** Seed Juniper Lantern (unpriced) with one engagement, Juniper Build, unpriced. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "Juniper Lantern", background: "Field notes", contacts: "hello@juniper.example" });
  await store.createEngagement({ clientId: "client-1", name: "Juniper Build" });
}

/** Seed a second client with one engagement, used for the archived-client case. */
async function seedSecond(store: Store): Promise<void> {
  await store.createClient({ name: "Birch Studio" });
  await store.createEngagement({ clientId: "client-2", name: "Birch Build" });
}

function clientRecord(store: Store, id = "client-1"): Json {
  const found = store.snapshot().clients.find((entry) => entry.id === id);
  assert.ok(found !== undefined, `snapshot holds ${id}`);
  return found as unknown as Json;
}

function engagementRecord(store: Store, id = "engagement-1"): Json {
  const found = store.snapshot().engagements.find((entry) => entry.id === id);
  assert.ok(found !== undefined, `snapshot holds ${id}`);
  return found as unknown as Json;
}

describe("store: the queued beforeEdit callback on updateClient and updateEngagement", () => {
  it("updateClient sees a detached, frozen predecessor after an earlier queued edit and can refuse", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const first = started.store.updateClient("client-1", { hourlyRate: 100 });
      const second = started.store.updateClient("client-1", { hourlyRate: 120 }, (snapshot) => {
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        assert.equal(Object.isFrozen(snapshot.clients), true, "the client list is frozen");
        const client = snapshot.clients.find((entry) => entry.id === "client-1");
        assert.equal(client?.hourlyRate, 100, "the callback sees the predecessor left by the earlier queued edit");
        assert.notEqual(snapshot, started.store.snapshot(), "the snapshot is detached");
      });
      await Promise.all([first, second]);
      assert.equal(clientRecord(started.store).hourlyRate, 120);

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      await assert.rejects(
        started.store.updateClient("client-1", { hourlyRate: 130 }, () => {
          throw new Error("refused client edit");
        }),
        /refused client edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore);

      const plain = await started.store.updateClient("client-1", { name: "Juniper Lantern Ltd" });
      assert.equal(plain.name, "Juniper Lantern Ltd", "a two-argument update still works");
    });
  });

  it("updateEngagement sees a detached, frozen predecessor and a thrown refusal aborts the commit", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const seen: Snapshot[] = [];
      await started.store.updateEngagement("engagement-1", { hourlyRate: 80 }, (snapshot) => {
        seen.push(snapshot);
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        assert.equal(Object.isFrozen(snapshot.engagements), true, "the engagement list is frozen");
        const engagement = snapshot.engagements.find((entry) => entry.id === "engagement-1");
        assert.equal(engagement?.hourlyRate, undefined, "the callback sees the pre-edit record");
      });
      assert.equal(seen.length, 1);
      assert.equal(engagementRecord(started.store).hourlyRate, 80);

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      await assert.rejects(
        started.store.updateEngagement("engagement-1", { hourlyRate: 90 }, () => {
          throw new Error("refused engagement edit");
        }),
        /refused engagement edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);

      const plain = await started.store.updateEngagement("engagement-1", { objectives: "Keep notes" });
      assert.equal(plain.objectives, "Keep notes", "a two-argument update still works");
    });
  });
});

describe("operations: set_client_rate directly", () => {
  it("D3: sets both own rates when the client restoration is queued in the same turn", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("client", "client-1", true);
      const plain = started.store.setArchived("client", "client-1", false);
      const clientRate = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("set_client_rate", {
        clientId: "client-1",
        hourlyRate: 100,
      }));
      const engagementRate = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("set_engagement_rate", {
        engagementId: "engagement-1",
        hourlyRate: 120,
      }));
      const [, clientReply, engagementReply] = await Promise.all([plain, settle(clientRate), settle(engagementRate)]);
      assert.equal(clientReply.status, 200, clientReply.body);
      assert.equal(engagementReply.status, 200, engagementReply.body);
      const clientResult = obj(obj(JSON.parse(clientReply.body))["result"]);
      assert.deepEqual(clientResult["changes"], { hourlyRate: { old: null, new: 100 } });
      const engagementResult = obj(obj(JSON.parse(engagementReply.body))["result"]);
      assert.deepEqual(engagementResult["changes"], { hourlyRate: { old: null, new: 120 } });
      const engagement = obj(engagementResult["engagement"]);
      assert.equal(engagement["applicableRate"], 120);
      assert.equal(engagement["rateSource"], "engagement");
      assert.equal(clientRecord(started.store).hourlyRate, 100);
      assert.equal(engagementRecord(started.store).hourlyRate, 120);
    });
  });

  it("sets, changes, repeats and clears the own rate, preserving the profile and reporting only stored changes", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const beforeActivity = started.store.snapshot().activity?.length ?? 0;

      const set = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 100 });
      assert.equal(set.client.hourlyRate, 100);
      assert.equal(set.client.name, "Juniper Lantern");
      assert.equal(set.client.background, "Field notes");
      assert.equal(set.client.contacts, "hello@juniper.example");
      assert.equal(set.client.stakeholders, "");
      assert.equal(set.client.requirements, "");
      assert.equal(set.client.objectives, "");
      assert.deepEqual(set.changes, { hourlyRate: { old: null, new: 100 } });
      assert.equal(clientRecord(started.store).hourlyRate, 100);
      assert.equal(started.store.snapshot().activity?.length ?? 0, beforeActivity + 1, "a real change records one event");

      const changed = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 120 });
      assert.equal(changed.client.hourlyRate, 120);
      assert.deepEqual(changed.changes, { hourlyRate: { old: 100, new: 120 } });

      const documentBefore = committed(started);
      const activityAfterChange = started.store.snapshot().activity?.length ?? 0;
      const repeated = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 120 });
      assert.deepEqual(repeated.changes, {}, "a repeated price is no change");
      assert.equal(committed(started), documentBefore, "a no-op keeps the committed bytes");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityAfterChange, "a no-op records no activity");

      const cleared = await setClientRateOperation(started.store, { clientId: "client-1", clearRate: true });
      assert.equal(cleared.client.hourlyRate, null);
      assert.deepEqual(cleared.changes, { hourlyRate: { old: 120, new: null } });
      assert.equal("hourlyRate" in clientRecord(started.store), false, "a cleared rate removes the stored property");

      const clearedAgain = await setClientRateOperation(started.store, { clientId: "client-1", clearRate: true });
      assert.deepEqual(clearedAgain.changes, {}, "clearing an already unset rate is no change");

      const zero = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 0 });
      assert.equal(zero.client.hourlyRate, 0, "explicit zero is stored as zero");
      assert.deepEqual(zero.changes, { hourlyRate: { old: null, new: 0 } });
      assert.equal(clientRecord(started.store).hourlyRate, 0);
    });
  });

  it("refuses an empty edit, ambiguous clears, missing and archived clients and malformed amounts", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;

      await assert.rejects(setClientRateOperation(started.store, { clientId: "client-1" }), /Supply at least one field to change\./);
      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 50, clearRate: true }),
        /Supply either hourlyRate or clearRate: true\./,
      );
      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", clearRate: false }),
        /Supply either hourlyRate or clearRate: true\./,
      );
      await assert.rejects(setClientRateOperation(started.store, { clientId: "client-9", hourlyRate: 50 }), /Unknown client client-9\./);
      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: -5 }),
        /^ValidationError: Hourly rate \(\$\) must be a nonnegative dollar amount with at most two decimal places$/,
      );
      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 12.345 }),
        /^ValidationError: Hourly rate \(\$\) must be a nonnegative dollar amount with at most two decimal places$/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "a refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "a refusal leaves the committed bytes unchanged");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a refusal records no activity");

      await started.store.setArchived("client", "client-1", true);
      await assert.rejects(setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 50 }), /Unknown client client-1\./);
    });
  });

  it("keeps an unchanged historical own price accepted after the Time settings tighten", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 200 });
      await started.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });

      const repeated = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 200 });
      assert.deepEqual(repeated.changes, {}, "the historical own price is accepted unchanged");
      assert.equal(clientRecord(started.store).hourlyRate, 200);

      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 150.01 }),
        /Enter an hourly rate from \$50\.00 to \$150\.00, or \$0\.00 for unpaid work\./,
      );
      await assert.rejects(
        setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 49.99 }),
        /Enter an hourly rate from \$50\.00 to \$150\.00, or \$0\.00 for unpaid work\./,
      );
      const zero = await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 0 });
      assert.equal(zero.client.hourlyRate, 0, "explicit zero stays permitted below a positive minimum");
    });
  });
});

describe("operations: set_engagement_rate directly", () => {
  it("sets an override, reports fallback fields, clears to unpriced or client fallback and reports no-ops", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);

      const unpriced = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 80 });
      assert.equal(unpriced.engagement.hourlyRate, 80);
      assert.equal(unpriced.engagement.applicableRate, 80);
      assert.equal(unpriced.engagement.rateSource, "engagement");
      assert.equal(unpriced.engagement.roundingRule, "quarter_hour");
      assert.deepEqual(unpriced.changes, { hourlyRate: { old: null, new: 80 } });

      await setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 120 });
      const equal = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 80 });
      assert.deepEqual(equal.changes, {}, "a repeated own price is no change even when it equals the inherited price");
      assert.equal(equal.engagement.applicableRate, 80);
      assert.equal(equal.engagement.rateSource, "engagement");

      const zero = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 0 });
      assert.equal(zero.engagement.hourlyRate, 0, "an explicit zero override stays zero");
      assert.equal(zero.engagement.applicableRate, 0);
      assert.equal(zero.engagement.rateSource, "engagement");
      assert.deepEqual(zero.changes, { hourlyRate: { old: 80, new: 0 } });

      const fallback = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", clearRate: true });
      assert.equal(fallback.engagement.hourlyRate, null);
      assert.equal(fallback.engagement.applicableRate, 120, "the derived client fallback is reported in the detail");
      assert.equal(fallback.engagement.rateSource, "client");
      assert.deepEqual(fallback.changes, { hourlyRate: { old: 0, new: null } }, "derived fallback is not a change key");
      assert.equal("hourlyRate" in engagementRecord(started.store), false, "the override property is omitted when cleared");

      const clearedAgain = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", clearRate: true });
      assert.deepEqual(clearedAgain.changes, {});

      await setClientRateOperation(started.store, { clientId: "client-1", clearRate: true });
      const unset = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 90 });
      assert.equal(unset.engagement.applicableRate, 90);
      await setEngagementRateOperation(started.store, { engagementId: "engagement-1", clearRate: true });
      const none = await setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 70 });
      await setEngagementRateOperation(started.store, { engagementId: "engagement-1", clearRate: true });
      assert.deepEqual(none.changes, { hourlyRate: { old: null, new: 70 } });
      const unpricedAgain = started.store.snapshot().engagements.find((entry) => entry.id === "engagement-1");
      assert.equal(unpricedAgain?.hourlyRate, undefined);
    });
  });

  it("refuses malformed engagement amounts, missing and hidden parents with the form wording", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await assert.rejects(
        setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: -1 }),
        /^ValidationError: Hourly rate \(\$, optional\) must be a nonnegative dollar amount with at most two decimal places$/,
      );
      await assert.rejects(
        setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 1.001 }),
        /^ValidationError: Hourly rate \(\$, optional\) must be a nonnegative dollar amount with at most two decimal places$/,
      );
      await assert.rejects(
        setEngagementRateOperation(started.store, { engagementId: "engagement-9", hourlyRate: 10 }),
        /Unknown engagement engagement-9\./,
      );
      await assert.rejects(setEngagementRateOperation(started.store, { engagementId: "engagement-1" }), /Supply at least one field to change\./);
      await started.store.setArchived("engagement", "engagement-1", true);
      await assert.rejects(
        setEngagementRateOperation(started.store, { engagementId: "engagement-1", hourlyRate: 10 }),
        /Unknown engagement engagement-1\./,
      );

      await seedSecond(started.store);
      await started.store.setArchived("client", "client-2", true);
      await assert.rejects(
        setEngagementRateOperation(started.store, { engagementId: "engagement-2", hourlyRate: 10 }),
        /Unknown engagement engagement-2\./,
        "an engagement hidden by an archived client is unknown",
      );
    });
  });

  it("keeps an out-of-band own price repeatable while a newly copied out-of-band inherited price fails, preserving ledger and rounding", async () => {
    const root = mkdtempSync(join(tmpdir(), "ops-set-rates-"));
    const document = {
      schemaVersion: 7,
      clients: [
        {
          id: "client-1",
          name: "Juniper Lantern",
          background: "Field notes",
          contacts: "",
          stakeholders: "",
          requirements: "",
          objectives: "",
          hourlyRate: 20000,
        },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Juniper Build", objectives: "", status: "active", hourlyRate: 300, roundingRule: "half_hour" },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      transcripts: [],
      activity: [{ id: 1, at: "2026-12-18T12:00:00.000Z", action: "create", targetKind: "client", targetId: "client-1" }],
      nextActivityId: 2,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "", lowest_hourly_rate: 50, highest_hourly_rate: 150 },
      timeEntries: [],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 2, timeEntries: 1 },
    };
    writeFileSync(join(root, "workspace.json"), JSON.stringify(document), "utf8");
    const store = await openStore(root);
    try {
      const repeated = await setEngagementRateOperation(store, { engagementId: "engagement-1", hourlyRate: 300 });
      assert.deepEqual(repeated.changes, {}, "repeating the historical own price succeeds under tightened settings");
      assert.equal(repeated.engagement.hourlyRate, 300);
      await assert.rejects(
        setEngagementRateOperation(store, { engagementId: "engagement-1", hourlyRate: 300.01 }),
        /Enter an hourly rate from \$50\.00 to \$150\.00, or \$0\.00 for unpaid work\./,
      );

      // Clearing the own override makes the next unpriced entry copy the
      // client's out-of-band 20,000, which the absolute $10,000.00 ceiling refuses.
      await setEngagementRateOperation(store, { engagementId: "engagement-1", clearRate: true });
      await assert.rejects(
        store.createTimeEntry({
          engagementId: "engagement-1",
          date: "2026-12-21",
          minutes: 60,
          kind: "build",
          description: "Copied basis",
          state: "confirmed",
          source: "assistant",
        }),
        /Enter an hourly rate from \$0\.00 to \$10,000\.00\. Correct the inherited rate or enter an override\./,
      );

      const entry = await store.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-20",
        minutes: 60,
        kind: "build",
        description: "Historical hour",
        state: "confirmed",
        source: "assistant",
        rate: 120,
      });
      assert.equal(entry.amount, 120);
      assert.equal(entry.roundingRule, "half_hour");
      await store.setTimeEntriesInvoice([entry.id], "JUN-1");
      await setClientRateOperation(store, { clientId: "client-1", hourlyRate: 130 });
      const stored = store.snapshot().timeEntries?.find((item) => item.id === entry.id);
      assert.equal(stored?.rate, 120, "the recorded rate stays");
      assert.equal(stored?.invoiceNumber, "JUN-1", "the invoice number stays");
      assert.equal(stored?.roundingRule, "half_hour", "the copied rounding rule stays");
      assert.equal(stored?.amount, 120, "the recorded amount stays");
    } finally {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("operations: set_client_rate and set_engagement_rate discovery and D1–D3 through MCP", () => {
  it("advertises both closed schemas with descriptions covering own prices, zero, clearing, limits and history", async () => {
    await withStoreClock(async (started) => {
      const listed = await started.client.listTools();
      assert.equal(listed.tools.length, 35, "the catalogue advertises 35 tools");
      const names = listed.tools.map((tool) => tool.name);
      assert.ok(names.includes("set_client_rate"));
      assert.ok(names.includes("set_engagement_rate"));
      const clientTool = listed.tools.find((entry) => entry.name === "set_client_rate");
      assert.ok(clientTool !== undefined);
      type Property = { readonly type: string; readonly description: string };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const clientSchema = clientTool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(clientSchema.properties), ["clientId", "hourlyRate", "clearRate"]);
      assert.deepEqual([...clientSchema.required], ["clientId"]);
      assert.equal(clientSchema.additionalProperties, false);
      assert.equal(clientSchema.properties.clientId.type, "string");
      assert.equal(clientSchema.properties.clientId.description.includes("nonblank"), true);
      assert.equal(clientSchema.properties.hourlyRate.type, "number");
      assert.equal(clientSchema.properties.clearRate.type, "boolean");
      const clientText = JSON.stringify(clientTool);
      for (const word of ["list_clients", "get_client", "own", "zero", "clearRate: true", "unpriced", "lowest", "highest", "10000", "two decimal", "changes", "historical"]) {
        assert.ok(clientText.includes(word), `set_client_rate discovery names ${word}`);
      }

      const engagementTool = listed.tools.find((entry) => entry.name === "set_engagement_rate");
      assert.ok(engagementTool !== undefined);
      const engagementSchema = engagementTool.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(engagementSchema.properties), ["engagementId", "hourlyRate", "clearRate"]);
      assert.deepEqual([...engagementSchema.required], ["engagementId"]);
      assert.equal(engagementSchema.additionalProperties, false);
      const engagementText = JSON.stringify(engagementTool);
      for (const word of ["get_engagement", "override", "applicableRate", "rateSource", "fallback", "zero", "clearRate: true", "10000", "two decimal", "historical"]) {
        assert.ok(engagementText.includes(word), `set_engagement_rate discovery names ${word}`);
      }

      const schema = findOperation("set_client_rate");
      assert.ok(schema !== undefined);
      assert.equal(schema.inputSchema.additionalProperties, false);
      assert.equal(findOperation("set_timesheet"), undefined, "an undeclared name stays undeclared");
    });
  });

  it("D1: sets 100, changes to 120, clears, then get_client shows the original profile unpriced", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const set = await callJson(started, "set_client_rate", { clientId: "client-1", hourlyRate: 100 });
      assert.equal(obj(set["client"])["hourlyRate"], 100);
      assert.deepEqual(set["changes"], { hourlyRate: { old: null, new: 100 } });
      const changed = await callJson(started, "set_client_rate", { clientId: "client-1", hourlyRate: 120 });
      assert.equal(obj(changed["client"])["hourlyRate"], 120);
      assert.deepEqual(changed["changes"], { hourlyRate: { old: 100, new: 120 } });
      const cleared = await callJson(started, "set_client_rate", { clientId: "client-1", clearRate: true });
      assert.equal(obj(cleared["client"])["hourlyRate"], null);
      assert.deepEqual(cleared["changes"], { hourlyRate: { old: 120, new: null } });

      const after = obj(await callJson(started, "get_client", { clientId: "client-1" }));
      const client = obj(after["client"]);
      assert.equal(client["name"], "Juniper Lantern");
      assert.equal(client["background"], "Field notes");
      assert.equal(client["contacts"], "hello@juniper.example");
      assert.equal(client["hourlyRate"], null);
      assert.equal("hourlyRate" in clientRecord(started.store), false, "the stored rate property is absent");

      const http = await postJson(started.origin, {
        operation: "set_client_rate",
        arguments: { clientId: "client-1", hourlyRate: 110 },
      });
      assert.equal(http.status, 200);
      const httpBody = JSON.parse(http.body) as { result: { client: Json; changes: Json } };
      assert.equal(httpBody.result.client["hourlyRate"], 110);
      assert.deepEqual(httpBody.result.changes, { hourlyRate: { old: null, new: 110 } });

      // The HTTP reply and the MCP text block are the same serialized { result }
      // for the same predecessor: clear in between so both answer 100 from null.
      await callJson(started, "set_client_rate", { clientId: "client-1", clearRate: true });
      const httpAgain = await postJson(started.origin, {
        operation: "set_client_rate",
        arguments: { clientId: "client-1", hourlyRate: 100 },
      });
      await callJson(started, "set_client_rate", { clientId: "client-1", clearRate: true });
      const mcp = JSON.parse(
        singleText(await started.client.callTool({ name: "set_client_rate", arguments: { clientId: "client-1", hourlyRate: 100 } })),
      );
      assert.equal(httpAgain.status, 200);
      assert.deepEqual((JSON.parse(httpAgain.body) as { result: Json }).result, mcp);
    });
  });

  it("D2: future entries follow the engagement override and client fallback while recorded entries keep their basis", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await callJson(started, "set_client_rate", { clientId: "client-1", hourlyRate: 120 });

      // A previously recorded manual entry that inherited the client's rate,
      // and an invoiced entry, keep their billing fields through later edits.
      const manual = await started.store.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-20",
        minutes: 30,
        kind: "prep",
        description: "Manual inherited",
        state: "confirmed",
        source: "manual",
      });
      assert.equal(manual.rate, 120, "the manual entry records the inherited basis");
      await started.store.setTimeEntriesInvoice([manual.id], "JUN-7");

      const first = obj(
        obj(
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-1",
            date: "2026-12-21",
            minutes: 60,
            kind: "build",
            description: "First draft",
            state: "confirmed",
          }),
        )["timeEntry"],
      );
      assert.equal(first["amount"], 120);
      assert.equal(first["rate"], 120);

      const override = await callJson(started, "set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 80 });
      assert.deepEqual(override["changes"], { hourlyRate: { old: null, new: 80 } });
      const overridden = obj(override["engagement"]);
      assert.equal(overridden["applicableRate"], 80);
      assert.equal(overridden["rateSource"], "engagement");
      assert.equal(overridden["hourlyRate"], 80);

      const second = obj(
        obj(
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-1",
            date: "2026-12-22",
            minutes: 60,
            kind: "build",
            description: "First draft",
            state: "confirmed",
          }),
        )["timeEntry"],
      );
      assert.equal(second["amount"], 80);
      assert.equal(second["rate"], 80);

      const clearOverride = await callJson(started, "set_engagement_rate", { engagementId: "engagement-1", clearRate: true });
      assert.deepEqual(clearOverride["changes"], { hourlyRate: { old: 80, new: null } });
      const fallback = obj(clearOverride["engagement"]);
      assert.equal(fallback["hourlyRate"], null);
      assert.equal(fallback["applicableRate"], 120);
      assert.equal(fallback["rateSource"], "client");

      const third = obj(
        obj(
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-1",
            date: "2026-12-23",
            minutes: 60,
            kind: "build",
            description: "First draft",
            state: "confirmed",
          }),
        )["timeEntry"],
      );
      assert.equal(third["amount"], 120);
      assert.equal(third["rate"], 120);

      const list = obj(await callJson(started, "list_time_entries", {}));
      const entries = list["entries"] as Json[];
      assert.deepEqual(entries.map((entry) => entry["date"]), ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"]);
      assert.deepEqual(entries.map((entry) => entry["rate"]), [120, 120, 80, 120]);
      assert.deepEqual(entries.map((entry) => entry["amount"]), [60, 120, 80, 120]);

      const storedManual = started.store.snapshot().timeEntries?.find((entry) => entry.id === manual.id);
      assert.equal(storedManual?.rate, 120);
      assert.equal(storedManual?.invoiceNumber, "JUN-7");
      assert.equal(storedManual?.rateInherited, true, "manual inherited provenance is preserved");
    });
  });

  it("D3: refuses rates outside tightened settings with the shared range and leaves bytes, ledger and activity unchanged", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await callJson(started, "set_client_rate", { clientId: "client-1", hourlyRate: 120 });
      await callJson(started, "set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 80 });
      await started.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      const message = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;

      const clientRefusal = await callError(started, "set_client_rate", { clientId: "client-1", hourlyRate: 49.99 });
      assert.equal(clientRefusal, message);
      const engagementRefusal = await callError(started, "set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 150.01 });
      assert.equal(engagementRefusal, message);

      const http = await postJson(started.origin, { operation: "set_client_rate", arguments: { clientId: "client-1", hourlyRate: 49.99 } });
      assert.equal(http.status, 400);
      assert.deepEqual(JSON.parse(http.body), { error: message });

      assert.equal(clientRecord(started.store).hourlyRate, 120, "the stored client rate remains 120");
      assert.equal(engagementRecord(started.store).hourlyRate, 80, "the stored engagement rate remains 80");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore);
    });
  });

  it("refuses missing and blank ids, wrong types, null, strings, ambiguous clears, name, roundingRule and hidden targets", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      assert.match(await callError(started, "set_client_rate", {}), /Missing argument: clientId\./);
      assert.match(await callError(started, "set_client_rate", { clientId: "  ", hourlyRate: 100 }), /must not be blank/);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", hourlyRate: "100" }), /must be a number/);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", hourlyRate: null }), /must be a number/);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", clearRate: "true" }), /must be a boolean/);
      assert.match(
        await callError(started, "set_client_rate", { clientId: "client-1", hourlyRate: 100, clearRate: true }),
        /Supply either hourlyRate or clearRate: true\./,
      );
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", clearRate: false }), /Supply either hourlyRate or clearRate: true\./);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1" }), /Supply at least one field to change\./);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", name: "Other" }), /Unknown argument: name\./);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-1", roundingRule: "none" }), /Unknown argument: roundingRule\./);
      assert.match(await callError(started, "set_client_rate", { clientId: "client-9", hourlyRate: 10 }), /Unknown client client-9\./);
      assert.match(await callError(started, "set_engagement_rate", { engagementId: "engagement-9", hourlyRate: 10 }), /Unknown engagement engagement-9\./);
      assert.match(await callError(started, "set_engagement_rate", { engagementId: "engagement-1", roundingRule: "none" }), /Unknown argument: roundingRule\./);
      assert.match(await callError(started, "set_engagement_rate", { engagementId: "engagement-1", name: "Other" }), /Unknown argument: name\./);

      // The unchanged range message keeps its exact wording and is not reworded.
      await started.store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      assert.equal(
        await callError(started, "set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 10 }),
        "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
      );

      // Hidden targets after archival answer 404 without writing.
      await started.store.setArchived("client", "client-1", true);
      const http = await postJson(started.origin, { operation: "set_client_rate", arguments: { clientId: "client-1", hourlyRate: 100 } });
      assert.equal(http.status, 404);
      assert.deepEqual(JSON.parse(http.body), { error: "Unknown client client-1." });
      const hiddenEngagement = await postJson(started.origin, {
        operation: "set_engagement_rate",
        arguments: { engagementId: "engagement-1", hourlyRate: 100 },
      });
      assert.equal(hiddenEngagement.status, 404);
      assert.deepEqual(JSON.parse(hiddenEngagement.body), { error: "Unknown engagement engagement-1." });
    });
  });

  it("awaiting pending replies yields the committed result and a generic store failure becomes 500", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const reply = settle(runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("set_client_rate", { clientId: "client-1", hourlyRate: 100 })));
      const settled = await reply;
      assert.equal(settled.status, 200);
      const firstBody = JSON.parse(settled.body) as { result: { client: Json; changes: Json } };
      assert.equal(firstBody.result.client["hourlyRate"], 100);
      assert.deepEqual(firstBody.result.changes, { hourlyRate: { old: null, new: 100 } });

      const pending = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("set_client_rate", { clientId: "client-1", hourlyRate: 120 }));
      assert.throws(() => Reflect.get(pending, "status"), /has not settled yet/);
      const resolved = await settle(pending);
      assert.equal(resolved.status, 200);
      assert.equal((JSON.parse(resolved.body) as { result: { client: Json } }).result.client["hourlyRate"], 120);
      const http = await postJson(started.origin, {
        operation: "set_engagement_rate",
        arguments: { engagementId: "engagement-1", hourlyRate: 80 },
      });
      assert.equal(http.status, 200);
      const mcpText = singleText(await started.client.callTool({ name: "set_engagement_rate", arguments: { engagementId: "engagement-1", hourlyRate: 80 } }));
      assert.equal(obj(obj(JSON.parse(mcpText))["engagement"])["hourlyRate"], 80);

      const fake = {
        ...started.store,
        snapshot: () => started.store.snapshot(),
        updateClient: async () => {
          await Promise.resolve();
          throw new Error("store exploded");
        },
        updateEngagement: async () => {
          await Promise.resolve();
          throw new Error("store exploded");
        },
      } as unknown as Store;
      const failure = await settle(runOperation(fake, () => new Date(2026, 11, 20, 12), bytes("set_client_rate", { clientId: "client-1", hourlyRate: 100 })));
      assert.equal(failure.status, 500);
      assert.deepEqual(JSON.parse(failure.body), { error: "An unexpected error occurred." });
      const failureEngagement = await settle(runOperation(fake, () => new Date(2026, 11, 20, 12), bytes("set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 100 })));
      assert.equal(failureEngagement.status, 500);
      assert.deepEqual(JSON.parse(failureEngagement.body), { error: "An unexpected error occurred." });
    });
  });

  it("queues a set after a plain edit so the captured predecessor is the earlier commit", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const first = started.store.updateClient("client-1", { hourlyRate: 60 });
      const second = setClientRateOperation(started.store, { clientId: "client-1", hourlyRate: 90 });
      await first;
      const result = await second;
      assert.deepEqual(result.changes, { hourlyRate: { old: 60, new: 90 } });
      assert.equal(clientRecord(started.store).hourlyRate, 90);
    });
  });
});
