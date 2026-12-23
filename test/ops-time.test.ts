/**
 * The three time-entry operations of the loopback JSON endpoint and the shared
 * MCP catalogue: `create_time_entry`, `update_time_entry` and `list_time_entries`.
 *
 * Each scenario starts from `test/mcp-harness.ts`: a temporary on-disk store,
 * the real loopback route table and the SDK client connected to the child
 * stdio bridge. D1 and D2 run through the real `POST /api/ops` envelope and
 * through one complete MCP workflow, comparing every returned projection with
 * the committed store snapshot. D3 starts a fresh workspace with two visible
 * engagements. The remaining scenarios cover discovery, refused arguments,
 * date validation, draft treatment, missing and archived targets, the invoice
 * lock and generic failure redaction.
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

/** North / Build / Launch priced at $100 with quarter-hour rounding. */
async function seedPriced(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Build",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
}

const SCOPE = {
  client: { id: "client-1", name: "North" },
  engagement: { id: "engagement-1", name: "Build" },
  project: { id: "project-1", name: "Launch" },
};

function settled(reply: OpsReply): Promise<OpsReply> {
  return Promise.resolve(reply as OpsReply & PromiseLike<OpsReply>);
}

describe("operations: time-entry discovery", () => {
  it("advertises the three tools with closed schemas, vocabulary and placement descriptions", async () => {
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
      const schemaOf = (name: string): { readonly tool: (typeof listed.tools)[number]; readonly schema: Schema } => {
        const tool = byName.get(name);
        assert.ok(tool !== undefined, `the tool list includes ${name}`);
        const schema = tool.inputSchema as unknown as Schema;
        assert.equal(schema.type, "object");
        assert.equal(schema.additionalProperties, false);
        return { tool, schema };
      };
      const placement = ["clientId", "engagementId", "projectId"];

      const create = schemaOf("create_time_entry");
      assert.deepEqual(Object.keys(create.schema.properties), [
        ...placement,
        "date",
        "minutes",
        "kind",
        "description",
        "type",
        "rate",
        "state",
      ]);
      assert.deepEqual([...create.schema.required], ["date", "minutes", "kind", "description"]);
      assert.equal(create.schema.properties.minutes.type, "number");
      assert.equal(create.schema.properties.rate.type, "number");
      for (const key of ["date", "kind", "description", "type", "state", ...placement]) {
        assert.equal(create.schema.properties[key].type, "string", `create_time_entry ${key} is a string`);
      }
      const createText = JSON.stringify(create.tool);
      for (const word of [
        "meeting",
        "build",
        "prep",
        "research",
        "admin",
        "billable",
        "bd",
        "learning",
        "admin_time",
        "draft",
        "confirmed",
        "assistant",
        "positive whole",
        "YYYY-MM-DD",
        "inherits",
        "override",
        "single-line",
      ]) {
        assert.ok(createText.includes(word), `create_time_entry discovery names ${word}`);
      }
      for (const key of Object.keys(create.schema.properties)) {
        assert.equal("choices" in create.schema.properties[key], false, `forwarded ${key} carries no choices`);
      }

      const update = schemaOf("update_time_entry");
      assert.deepEqual(Object.keys(update.schema.properties), [
        "timeEntryId",
        "date",
        "minutes",
        "kind",
        "type",
        "description",
        "rate",
        "state",
      ]);
      assert.deepEqual([...update.schema.required], ["timeEntryId"]);
      const updateText = JSON.stringify(update.tool);
      for (const word of ["hours", "amount", "invoice", "source", "draft", "confirmed", "zero"]) {
        assert.ok(updateText.includes(word), `update_time_entry discovery names ${word}`);
      }

      const list = schemaOf("list_time_entries");
      assert.deepEqual(Object.keys(list.schema.properties), [
        "clientId",
        "engagementId",
        "projectId",
        "from",
        "to",
        "type",
        "state",
        "unbilledOnly",
      ]);
      assert.deepEqual([...list.schema.required], []);
      assert.equal(list.schema.properties.unbilledOnly.type, "boolean");
      const listText = JSON.stringify(list.tool);
      for (const word of ["byClient", "totals", "inclusive", "unbilledOnly", "billable", "admin_time", "draft"]) {
        assert.ok(listText.includes(word), `list_time_entries discovery names ${word}`);
      }
      for (const key of ["from", "to"]) {
        assert.equal(list.schema.properties[key].type, "string", `list_time_entries ${key} is a string`);
      }
      const lower = list.schema.properties.from.description;
      for (const word of ["inclusive", "lower bound", "YYYY-MM-DD", "unrestricted", "empty string"]) {
        assert.ok(lower.includes(word), `list_time_entries from description names ${word}`);
      }
      assert.ok(/omit/i.test(lower), "list_time_entries from description names omission");
      assert.ok(/refused|invalid/i.test(lower), "list_time_entries from description refuses an empty string");
      const upper = list.schema.properties.to.description;
      for (const word of ["inclusive", "upper bound", "YYYY-MM-DD", "unrestricted", "empty string"]) {
        assert.ok(upper.includes(word), `list_time_entries to description names ${word}`);
      }
      assert.ok(/omit/i.test(upper), "list_time_entries to description names omission");
      assert.ok(/refused|invalid/i.test(upper), "list_time_entries to description refuses an empty string");
      assert.ok(upper.includes("to before from"), "list_time_entries to description keeps the reversed-range guidance");
    });
  });
});

describe("operations: time entries D1 — create through HTTP and MCP", () => {
  it("commits time-1 as an assistant draft with 0.75 hours and amount 75 under the priced engagement", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);

      const http = await postJson(started.origin, {
        operation: "create_time_entry",
        arguments: {
          projectId: "project-1",
          date: "2026-12-18",
          minutes: 50,
          kind: "prep",
          description: "Prepare agenda",
        },
      });
      assert.equal(http.status, 200, http.body);
      const body = JSON.parse(http.body) as { result: { timeEntry: Json } };
      const created = body.result.timeEntry;
      assert.equal(created["id"], "time-1");
      assert.equal(created["source"], "assistant");
      assert.equal(created["state"], "draft");
      assert.equal(created["type"], "billable");
      assert.equal(created["date"], "2026-12-18");
      assert.equal(created["minutes"], 50);
      assert.equal(created["kind"], "prep");
      assert.equal(created["description"], "Prepare agenda");
      assert.equal(created["rate"], 100);
      assert.equal(created["roundingRule"], "quarter_hour");
      assert.equal(created["hours"], 0.75);
      assert.equal(created["amount"], 75);
      assert.equal(created["invoiceNumber"], "");
      assert.equal(created["clientId"], "client-1");
      assert.equal(created["engagementId"], "engagement-1");
      assert.equal(created["projectId"], "project-1");
      assert.deepEqual(created["scope"], SCOPE);

      const stored = started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1");
      assert.ok(stored !== undefined, "the running store holds time-1");
      assert.equal(stored.source, "assistant");
      assert.equal(stored.amount, 75);
      const document = JSON.parse(committed(started)) as { timeEntries: Json[] };
      assert.equal(document.timeEntries[0]["id"], "time-1");

      const mcp = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-19",
            minutes: 50,
            kind: "prep",
            description: "Prepare agenda",
          })
        )["timeEntry"],
      );
      assert.equal(mcp["id"], "time-2");
      assert.equal(mcp["hours"], 0.75);
      assert.equal(mcp["amount"], 75);
      assert.deepEqual(mcp["scope"], SCOPE);
      assert.equal(started.store.snapshot().timeEntries?.length, 2);
    });
  });

  it("keeps zero and explicit terms, and refuses calculated, undeclared, mistyped and enum-invalid arguments", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const zero = obj(
        (
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-1",
            date: "2026-12-18",
            minutes: 30,
            kind: "research",
            description: "Discovery",
            type: "bd",
            rate: 0,
            state: "draft",
          })
        )["timeEntry"],
      );
      assert.equal(zero["rate"], 0, "a zero rate override is kept rather than replaced by the engagement rate");
      assert.equal(zero["amount"], 0);
      assert.equal(zero["type"], "bd");
      assert.equal("projectId" in zero, false, "an engagement-only entry carries no projectId");
      assert.deepEqual(zero["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });

      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const base = {
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "build",
        description: "Work",
      };
      for (const field of ["hours", "amount", "invoiceNumber", "source", "id", "roundingRule", "archived"]) {
        const reply = await postJson(started.origin, {
          operation: "create_time_entry",
          arguments: { ...base, [field]: 1 },
        });
        assert.equal(reply.status, 400, `${field} is refused`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }
      for (const [key, value, declared] of [
        ["minutes", "30", "number"],
        ["minutes", null, "number"],
        ["rate", "80", "number"],
        ["rate", null, "number"],
        ["date", 20261218, "string"],
        ["description", false, "string"],
      ] as const) {
        const reply = await postJson(started.origin, {
          operation: "create_time_entry",
          arguments: { ...base, [key]: value },
        });
        assert.equal(reply.status, 400, `${key} must match its declared type`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Argument ${key} must be a ${declared}.` });
      }
      for (const [key, value] of [
        ["kind", "lunch"],
        ["type", "pro_bono"],
        ["state", "open"],
      ] as const) {
        const reply = await postJson(started.origin, {
          operation: "create_time_entry",
          arguments: { ...base, [key]: value },
        });
        assert.equal(reply.status, 400, `${key} is a closed choice`);
        assert.match((JSON.parse(reply.body) as { error: string }).error, new RegExp(`^Argument ${key} must be one of `));
      }
      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the committed document unchanged");
    });
  });
});

describe("operations: time entries D2 — update and list through one MCP workflow", () => {
  it("confirms time-1 at rate 80 and lists unbilled confirmed work with matching totals", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const created = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-18",
            minutes: 50,
            kind: "prep",
            description: "Prepare agenda",
          })
        )["timeEntry"],
      );
      assert.equal(created["id"], "time-1");
      const second = obj(
        (
          await callJson(started, "create_time_entry", {
            projectId: "project-1",
            date: "2026-12-18",
            minutes: 20,
            kind: "admin",
            description: "Notes",
          })
        )["timeEntry"],
      );
      assert.equal(second["id"], "time-2");

      const updated = obj(
        (
          await callJson(started, "update_time_entry", {
            timeEntryId: "time-1",
            state: "confirmed",
            rate: 80,
          })
        )["timeEntry"],
      );
      assert.equal(updated["id"], "time-1");
      assert.equal(updated["state"], "confirmed");
      assert.equal(updated["rate"], 80);
      assert.equal(updated["minutes"], 50, "an omitted minutes field keeps its stored value");
      assert.equal(updated["description"], "Prepare agenda");
      assert.equal(updated["hours"], 0.75);
      assert.equal(updated["amount"], 60);
      assert.equal(updated["source"], "assistant");
      assert.equal(updated["roundingRule"], "quarter_hour");
      assert.deepEqual(updated["scope"], SCOPE);
      const stored = started.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1");
      assert.equal(stored?.state, "confirmed");
      assert.equal(stored?.amount, 60);

      const listed = await callJson(started, "list_time_entries", {
        projectId: "project-1",
        from: "2026-12-18",
        to: "2026-12-18",
        unbilledOnly: true,
      });
      assert.deepEqual((listed["entries"] as Json[]).map((entry) => entry["id"]), ["time-1", "time-2"]);
      assert.equal((listed["entries"] as Json[])[0]["amount"], 60);
      assert.deepEqual((listed["entries"] as Json[])[0]["scope"], SCOPE);
      assert.deepEqual(listed["byClient"], [
        { clientId: "client-1", clientName: "North", minutes: 50, hours: 0.75, amount: 60, count: 1 },
      ]);
      assert.deepEqual(listed["totals"], { minutes: 50, hours: 0.75, amount: 60, count: 1 });

      const http = await postJson(started.origin, {
        operation: "list_time_entries",
        arguments: { projectId: "project-1", from: "2026-12-18", to: "2026-12-18", unbilledOnly: true },
      });
      assert.equal(http.status, 200);
      assert.deepEqual((JSON.parse(http.body) as { result: Json }).result, listed);

      const direct: OpsReply = runOperation(
        started.store,
        () => new Date(2026, 11, 18, 12),
        new TextEncoder().encode(
          JSON.stringify({
            operation: "list_time_entries",
            arguments: { projectId: "project-1", from: "2026-12-18", to: "2026-12-18", unbilledOnly: true },
          }),
        ),
      );
      assert.equal(typeof (direct as unknown as { then?: unknown }).then, "undefined", "a read is a plain synchronous reply");
      assert.equal(direct.status, 200);
      assert.deepEqual((JSON.parse(direct.body) as { result: Json }).result, listed);

      const all = await callJson(started, "list_time_entries", { projectId: "project-1" });
      assert.deepEqual(all["totals"], { minutes: 70, hours: 1, amount: 85, count: 2 });
    });
  });
});

describe("operations: time entries — refusals, validation, missing and locked records", () => {
  it("refuses invalid edits, impossible and reversed bounds, missing and archived targets and redacts failures", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      await callJson(started, "create_time_entry", {
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Prepare agenda",
      });

      const empty = await postJson(started.origin, {
        operation: "update_time_entry",
        arguments: { timeEntryId: "time-1" },
      });
      assert.equal(empty.status, 400);
      assert.deepEqual(JSON.parse(empty.body), { error: "time entry edit must supply at least one field" });

      for (const field of ["hours", "amount", "invoiceNumber", "source", "clientId", "projectId"]) {
        const reply = await postJson(started.origin, {
          operation: "update_time_entry",
          arguments: { timeEntryId: "time-1", description: "Work", [field]: "x" },
        });
        assert.equal(reply.status, 400, `${field} is refused on update`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }

      const impossibleCreate = await postJson(started.origin, {
        operation: "create_time_entry",
        arguments: {
          projectId: "project-1",
          date: "2023-02-29",
          minutes: 10,
          kind: "prep",
          description: "Work",
        },
      });
      assert.equal(impossibleCreate.status, 400);
      assert.deepEqual(JSON.parse(impossibleCreate.body), { error: "time entry.date must be a real calendar date" });

      const multiline = await postJson(started.origin, {
        operation: "update_time_entry",
        arguments: { timeEntryId: "time-1", description: "Line one\nLine two" },
      });
      assert.equal(multiline.status, 400);
      assert.deepEqual(JSON.parse(multiline.body), {
        error: "time entry edit.description must be single-line text",
      });

      const blankConfirmed = await postJson(started.origin, {
        operation: "update_time_entry",
        arguments: { timeEntryId: "time-1", state: "confirmed", description: "   " },
      });
      assert.equal(blankConfirmed.status, 400);
      assert.deepEqual(JSON.parse(blankConfirmed.body), {
        error: "time entry.description must be nonblank on a confirmed entry",
      });

      const badDate = await postJson(started.origin, {
        operation: "list_time_entries",
        arguments: { from: "2026-02-30" },
      });
      assert.equal(badDate.status, 400);
      assert.deepEqual(JSON.parse(badDate.body), { error: "from must be a real calendar date" });

      const reversed = await postJson(started.origin, {
        operation: "list_time_entries",
        arguments: { from: "2026-12-19", to: "2026-12-18" },
      });
      assert.equal(reversed.status, 400);
      assert.deepEqual(JSON.parse(reversed.body), { error: "from must not be after to" });

      const badFilter = await postJson(started.origin, {
        operation: "list_time_entries",
        arguments: { state: "open" },
      });
      assert.equal(badFilter.status, 400);
      assert.deepEqual(JSON.parse(badFilter.body), {
        error: "Argument state must be one of draft, confirmed.",
      });

      const unknownUpdate = await postJson(started.origin, {
        operation: "update_time_entry",
        arguments: { timeEntryId: "time-99", description: "Work" },
      });
      assert.equal(unknownUpdate.status, 404);
      assert.deepEqual(JSON.parse(unknownUpdate.body), { error: "Unknown time entry time-99." });

      const unknownProject = await postJson(started.origin, {
        operation: "create_time_entry",
        arguments: {
          projectId: "project-77",
          date: "2026-12-18",
          minutes: 10,
          kind: "prep",
          description: "Work",
        },
      });
      assert.equal(unknownProject.status, 404);
      assert.deepEqual(JSON.parse(unknownProject.body), { error: "Unknown project project-77." });

      await started.store.setArchived("project", "project-1", true);
      const archivedUpdate = await postJson(started.origin, {
        operation: "update_time_entry",
        arguments: { timeEntryId: "time-1", description: "Work" },
      });
      assert.equal(archivedUpdate.status, 404);
      assert.deepEqual(JSON.parse(archivedUpdate.body), { error: "Unknown time entry time-1." });
      const archivedList = await callJson(started, "list_time_entries", {});
      assert.deepEqual(archivedList["entries"], []);
      assert.deepEqual(archivedList["totals"], { minutes: 0, hours: 0, amount: 0, count: 0 });
      await started.store.setArchived("project", "project-1", false);

      const failing = new Proxy(started.store, {
        get(target, prop, receiver) {
          if (prop === "createTimeEntry") {
            return () => Promise.reject(new Error("boom at /tmp/secret/workspace.json"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const pending = runOperation(
        failing,
        () => new Date(),
        new TextEncoder().encode(
          JSON.stringify({
            operation: "create_time_entry",
            arguments: {
              projectId: "project-1",
              date: "2026-12-18",
              minutes: 10,
              kind: "prep",
              description: "Work",
            },
          }),
        ),
      );
      assert.throws(() => pending.status, "the status is guarded until the write settles");
      assert.throws(() => pending.body, "the body is guarded until the write settles");
      const outcome = await settled(pending);
      assert.equal(outcome.status, 500);
      assert.deepEqual(JSON.parse(outcome.body), { error: "An unexpected error occurred." });
      assert.equal(outcome.body.includes("workspace.json"), false);
    });
  });

  it("refuses an invoiced edit, leaves the record unchanged and succeeds after the lock is cleared", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      await callJson(started, "create_time_entry", {
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Prepare agenda",
        state: "confirmed",
      });
      await started.store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
      const locked = JSON.stringify(started.store.snapshot().timeEntries);

      const refusal = await callError(started, "update_time_entry", { timeEntryId: "time-1", rate: 80 });
      assert.equal(refusal, "An invoiced time entry cannot be edited");
      assert.equal(JSON.stringify(started.store.snapshot().timeEntries), locked, "the locked record is unchanged");

      await started.store.clearTimeEntryInvoice("time-1");
      const retried = obj(
        (
          await callJson(started, "update_time_entry", {
            timeEntryId: "time-1",
            rate: 80,
          })
        )["timeEntry"],
      );
      assert.equal(retried["id"], "time-1");
      assert.equal(retried["rate"], 80);
      assert.equal(retried["amount"], 60);
      assert.equal(retried["state"], "confirmed");
    });
  });
});

describe("operations: date bounds — empty strings are refused, omission stays open", () => {
  /** Three confirmed billable entries on consecutive days under the priced North / Build engagement. */
  async function seedThreeEntries(store: Store): Promise<void> {
    await seedPriced(store);
    for (const [date, description] of [
      ["2026-12-17", "First day"],
      ["2026-12-18", "Second day"],
      ["2026-12-19", "Third day"],
    ]) {
      await store.createTimeEntry({
        engagementId: "engagement-1",
        date,
        minutes: 60,
        kind: "build",
        description,
        type: "billable",
        state: "confirmed",
      });
    }
  }

  /** One `list_time_entries` argument object as the JSON envelope carries it. */
  function listRequest(arguments_: Record<string, unknown>): Record<string, unknown> {
    return { operation: "list_time_entries", arguments: arguments_ };
  }

  /** The parsed reply's `result` object. */
  function resultOf(reply: RawReply): Json {
    assert.equal(reply.status, 200, `the query succeeds: ${reply.body}`);
    return obj((JSON.parse(reply.body) as { result: unknown }).result);
  }

  /** The ordered entry ids of one successful list reply. */
  function entryIds(result: Json): unknown[] {
    const entries = result["entries"];
    assert.ok(Array.isArray(entries), "a successful list carries an entries array");
    return (entries as unknown[]).map((entry) => obj(entry)["id"]);
  }

  it("D3: an omitted date bound and empty hierarchy ids stay open across the whole three-entry ledger", async () => {
    await withHarness(async (started) => {
      await seedThreeEntries(started.store);

      const reply = await postJson(
        started.origin,
        listRequest({ clientId: "", engagementId: "", projectId: "" }),
      );
      const result = resultOf(reply);
      assert.deepEqual(entryIds(result), ["time-1", "time-2", "time-3"]);
      assert.deepEqual(result["totals"], { minutes: 180, hours: 3, amount: 300, count: 3 });
    });
  });

  it("D1: refuses an empty from bound and accepts an inclusive lower date on the same ledger", async () => {
    await withHarness(async (started) => {
      await seedThreeEntries(started.store);

      const refused = await postJson(started.origin, listRequest({ from: "" }));
      assert.equal(refused.status, 400);
      assert.deepEqual(JSON.parse(refused.body), { error: "from must be a YYYY-MM-DD date" });

      const retried = resultOf(await postJson(started.origin, listRequest({ from: "2026-12-18" })));
      assert.deepEqual(entryIds(retried), ["time-2", "time-3"]);
      assert.equal(obj(retried["totals"])["count"], 2);
    });
  });

  it("D2: refuses an empty to bound and accepts an inclusive upper date on the same ledger", async () => {
    await withHarness(async (started) => {
      await seedThreeEntries(started.store);

      const refused = await postJson(started.origin, listRequest({ to: "" }));
      assert.equal(refused.status, 400);
      assert.deepEqual(JSON.parse(refused.body), { error: "to must be a YYYY-MM-DD date" });

      const retried = resultOf(await postJson(started.origin, listRequest({ to: "2026-12-18" })));
      assert.deepEqual(entryIds(retried), ["time-1", "time-2"]);
      assert.equal(obj(retried["totals"])["count"], 2);
    });
  });
});

describe("operations: time entries D3 — ambiguous client and retry in a fresh workspace", () => {
  it("refuses the ambiguous placement, changes nothing and saves the retry as time-1", async () => {
    await withHarness(async (started) => {
      await started.store.createClient({ name: "North" });
      await started.store.createEngagement({ clientId: "client-1", name: "Build" });
      await started.store.createEngagement({ clientId: "client-1", name: "Support" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const args = {
        clientId: "client-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Prepare agenda",
      };
      const refusal = await callError(started, "create_time_entry", args);
      assert.equal(
        refusal,
        "Choose an engagement for North (client-1) from Build (engagement-1), Support (engagement-2).",
      );
      const http = await postJson(started.origin, { operation: "create_time_entry", arguments: args });
      assert.equal(http.status, 400);
      assert.deepEqual(JSON.parse(http.body), { error: refusal });
      assert.equal(JSON.stringify(started.store.snapshot()), before);
      assert.equal(committed(started), documentBefore);

      const created = obj(
        (
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-2",
            date: "2026-12-18",
            minutes: 50,
            kind: "prep",
            description: "Prepare agenda",
          })
        )["timeEntry"],
      );
      assert.equal(created["id"], "time-1");
      assert.equal(created["engagementId"], "engagement-2");
      assert.deepEqual(created["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-2", name: "Support" },
        project: null,
      });
      assert.equal(started.store.snapshot().timeEntries?.length, 1);
    });
  });
});

describe("operations: the inherited rate distinction stays private to the store", () => {
  it("keeps rateInherited out of the update, list and invoice responses while the effective price stays", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      // Seed one manual entry whose engagement had terms at create time and
      // that stores no explicit rate, so the projection carries the private
      // rateInherited marker that the shared spread would expose.
      await started.store.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "prep",
        description: "Inherited manual work",
        state: "confirmed",
      });
      const stored = started.store.snapshot().timeEntries?.[0];
      assert.equal(stored?.rateInherited, true, "the store projection marks an inherited manual entry");

      const updated = obj(
        (
          await callJson(started, "update_time_entry", {
            timeEntryId: "time-1",
            description: "Renamed inherited work",
          })
        )["timeEntry"],
      );
      assert.equal(updated["rate"], 100, "the effective historical rate survives the update");
      assert.equal(updated["amount"], 50);
      assert.equal("rateInherited" in updated, false, "the internal marker never reaches the reply");
      assert.equal("inheritedRate" in updated, false, "the stored basis is not echoed");
      assert.deepEqual(updated["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });

      const listed = await callJson(started, "list_time_entries", { engagementId: "engagement-1" });
      const entries = listed["entries"];
      assert.ok(Array.isArray(entries));
      const row = obj((entries as unknown[])[0]);
      assert.equal(row["rate"], 100);
      assert.equal(row["amount"], 50);
      assert.equal("rateInherited" in row, false, "the list projection never exposes the marker");
      assert.equal("inheritedRate" in row, false);

      const stamped = await started.store.setTimeEntriesInvoice(["time-1"], "DEMO-1");
      assert.equal(stamped[0]?.rate, 100);
      assert.equal(stamped[0]?.rateInherited, true, "the store keeps the distinction for its own views");
      const cleared = obj(
        (
          await callJson(started, "clear_time_entry_invoice", { timeEntryId: "time-1" })
        )["timeEntry"],
      );
      assert.equal(cleared["invoiceNumber"], "");
      assert.equal(cleared["rate"], 100);
      assert.equal("rateInherited" in cleared, false, "clearing the invoice exposes no internal field");

      const set = await callJson(started, "set_time_entries_invoice", {
        timeEntryIds: ["time-1"],
        invoiceNumber: "DEMO-2",
      });
      const stampedRows = set["timeEntries"];
      assert.ok(Array.isArray(stampedRows));
      const invoiceRow = obj((stampedRows as unknown[])[0]);
      assert.equal(invoiceRow["invoiceNumber"], "DEMO-2");
      assert.equal(invoiceRow["rate"], 100);
      assert.equal("rateInherited" in invoiceRow, false, "the invoice batch never exposes the marker");
    });
  });

  it("refuses the internal vocabulary in public arguments and keeps the closed schema", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      for (const key of ["inheritRate", "inheritedRate", "rateInherited"]) {
        for (const value of [true, 100, null]) {
          const created = await postJson(started.origin, {
            operation: "create_time_entry",
            arguments: {
              engagementId: "engagement-1",
              date: "2026-12-18",
              minutes: 30,
              kind: "prep",
              description: "Work",
              [key]: value,
            },
          });
          assert.equal(created.status, 400, `create_time_entry refuses ${key}`);
          assert.deepEqual(JSON.parse(created.body), { error: `Unknown argument: ${key}.` });
        }
      }
      const created = obj(
        (
          await callJson(started, "create_time_entry", {
            engagementId: "engagement-1",
            date: "2026-12-18",
            minutes: 30,
            kind: "prep",
            description: "Work",
          })
        )["timeEntry"],
      );
      assert.equal(created["id"], "time-1");
      const seeded = JSON.stringify(started.store.snapshot());
      for (const key of ["inheritRate", "inheritedRate", "rateInherited"]) {
        const reply = await postJson(started.origin, {
          operation: "update_time_entry",
          arguments: { timeEntryId: "time-1", [key]: true },
        });
        assert.equal(reply.status, 400, `update_time_entry refuses ${key}`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${key}.` });
      }
      assert.equal(JSON.stringify(started.store.snapshot()), seeded, "every refusal leaves the snapshot unchanged");
      assert.notEqual(seeded, before, "the seeded manual entry did commit");
      assert.notEqual(committed(started), documentBefore);
    });
  });
});
