/**
 * The shared argument readers of `src/ops-arguments.ts`, exercised directly and
 * then through the real `POST /api/ops` endpoint of the running web application.
 *
 * The direct scenarios cover own properties, inherited properties, an absent
 * key, a null-prototype object and blank, whitespace-only and padded strings.
 * The dispatch scenarios use the reusable fixture of `test/mcp-harness.ts` with
 * invented data only: a task create and a follow-up owner-only patch, a priced
 * time-entry create inheriting the engagement rate beside an explicit zero, and
 * a string minute refusal followed by the numeric retry.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { hasArgument, optionalString } from "../src/ops-arguments.ts";
import type { Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

/** The raw HTTP reply of one loopback POST /api/ops request. */
interface RawReply {
  readonly status: number;
  readonly body: string;
}

function obj(value: unknown): Json {
  return value as Json;
}

/** POST one `{operation, arguments}` envelope with a matching Origin. */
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
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The committed workspace document: an independent view of what was saved. */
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

describe("arguments: the shared own-property readers", () => {
  it("D1: reads own properties only, keeps blank and falsy values and supports prototype-free objects", () => {
    const inherited = Object.create({ owner: "Other" }) as Record<string, unknown>;
    inherited.context = "";
    inherited.rate = 0;
    inherited.unbilledOnly = false;

    assert.equal(hasArgument(inherited, "owner"), false, "an inherited property is not supplied");
    assert.equal(optionalString(inherited, "owner"), undefined, "an absent optional string is undefined");
    assert.equal(hasArgument(inherited, "context"), true, "an explicitly supplied blank string is present");
    assert.equal(optionalString(inherited, "context"), "", "a supplied blank string is returned verbatim");
    assert.equal(hasArgument(inherited, "rate"), true, "a numeric zero is present");
    assert.equal(inherited["rate"], 0, "the zero value is kept as submitted");
    assert.equal(hasArgument(inherited, "unbilledOnly"), true, "a boolean false is present");
    assert.equal(inherited["unbilledOnly"], false, "the false value is kept as submitted");
    assert.equal(hasArgument(inherited, "missing"), false, "a completely absent key is not present");
    assert.equal(optionalString(inherited, "missing"), undefined, "an absent key reads as undefined");
  });

  it("supports a null-prototype object and returns padded and whitespace-only strings byte-for-byte", () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.title = "  Plan  ";
    bare.owner = "   ";
    bare.context = "";

    assert.equal(hasArgument(bare, "title"), true, "an own property on a null-prototype object is present");
    assert.equal(optionalString(bare, "title"), "  Plan  ", "a padded string is returned untrimmed");
    assert.equal(optionalString(bare, "owner"), "   ", "a whitespace-only string is returned untrimmed");
    assert.equal(optionalString(bare, "context"), "", "a blank string is returned as the empty string");
    assert.equal(hasArgument(bare, "notes"), false, "an absent key on a null-prototype object is absent");
    assert.equal(optionalString(bare, "notes"), undefined, "an absent key reads as undefined");
  });
});

/** North / Build priced at $100 with quarter-hour rounding. */
async function seedPriced(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
}

describe("arguments: the readers through the real operations endpoint", () => {
  it("D2: a task create keeps supplied whitespace untrimmed and the owner-only patch clears an empty value", async () => {
    await withHarness(async (started) => {
      await started.store.createClient({ name: "North" });
      await started.store.createEngagement({ clientId: "client-1", name: "Build" });

      const created = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "  Plan  ", owner: "  Ada  " },
      });
      assert.equal(created.status, 200, created.body);
      const task = obj(obj(obj(JSON.parse(created.body))["result"])["task"]);
      assert.equal(task["title"], "  Plan  ", "the padded title is kept byte-for-byte");
      assert.equal(task["owner"], "  Ada  ", "the padded owner is kept byte-for-byte");
      assert.equal(task["context"], "", "an omitted context keeps the store's empty default");
      const taskId = task["id"] as string;

      const patched = await postJson(started.origin, {
        operation: "patch_task",
        arguments: { taskId, owner: "" },
      });
      assert.equal(patched.status, 200, patched.body);
      const saved = obj(obj(obj(JSON.parse(patched.body))["result"])["task"]);
      assert.equal(saved["id"], taskId);
      assert.equal(saved["owner"], "", "a supplied empty owner clears the stored owner");
      assert.equal(saved["title"], "  Plan  ", "the title stays as stored");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === taskId);
      assert.equal(stored?.owner, "");
      assert.equal(stored?.title, "  Plan  ");
    });
  });

  it("D3: an omitted rate inherits the engagement price while an explicit zero stays zero", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const entry = { engagementId: "engagement-1", date: "2026-12-18", minutes: 30, kind: "build", description: "Plan" };

      const inheritedReply = await postJson(started.origin, { operation: "create_time_entry", arguments: entry });
      assert.equal(inheritedReply.status, 200, inheritedReply.body);
      const inherited = obj(obj(obj(JSON.parse(inheritedReply.body))["result"])["timeEntry"]);
      assert.equal(inherited["rate"], 100, "an omitted rate inherits the engagement rate");
      assert.equal(inherited["amount"], 50, "half an hour at $100 earns $50");

      const zeroReply = await postJson(started.origin, {
        operation: "create_time_entry",
        arguments: { ...entry, rate: 0 },
      });
      assert.equal(zeroReply.status, 200, zeroReply.body);
      const zero = obj(obj(obj(JSON.parse(zeroReply.body))["result"])["timeEntry"]);
      assert.equal(zero["rate"], 0, "a supplied zero rate is kept rather than replaced");
      assert.equal(zero["amount"], 0, "an unpaid entry earns nothing");

      const snapshot = started.store.snapshot().timeEntries ?? [];
      const first = snapshot.find((record) => record.id === inherited["id"]);
      const second = snapshot.find((record) => record.id === zero["id"]);
      assert.equal(first?.rate, 100);
      assert.equal(first?.amount, 50);
      assert.equal(second?.rate, 0);
      assert.equal(second?.amount, 0);
      const document = JSON.parse(committed(started)) as { timeEntries: Json[] };
      assert.equal(document.timeEntries.length, 2, "both entries reached the committed document");
      assert.equal(document.timeEntries[0]["rate"], 100);
      assert.equal(document.timeEntries[1]["rate"], 0);
    });
  });

  it("D4: a string minute count is refused and the numeric retry saves time-1", async () => {
    await withHarness(async (started) => {
      await seedPriced(started.store);
      const entry = { engagementId: "engagement-1", date: "2026-12-18", minutes: 30, kind: "build", description: "Plan" };

      const refused = await postJson(started.origin, {
        operation: "create_time_entry",
        arguments: { ...entry, minutes: "30" },
      });
      assert.equal(refused.status, 400, refused.body);
      assert.deepEqual(JSON.parse(refused.body), { error: "Argument minutes must be a number." });
      assert.equal((started.store.snapshot().timeEntries ?? []).length, 0, "a refusal saves nothing");

      const accepted = await postJson(started.origin, { operation: "create_time_entry", arguments: entry });
      assert.equal(accepted.status, 200, accepted.body);
      const saved = obj(obj(obj(JSON.parse(accepted.body))["result"])["timeEntry"]);
      assert.equal(saved["id"], "time-1", "the first accepted create allocates time-1");
      assert.equal(saved["minutes"], 30);
      const committedEntries = (JSON.parse(committed(started)) as { timeEntries: Json[] }).timeEntries;
      assert.equal(committedEntries.length, 1);
      assert.equal(committedEntries[0]["id"], "time-1");
      assert.equal(committedEntries[0]["minutes"], 30);
      const stored = (started.store.snapshot().timeEntries ?? []).find((record) => record.id === "time-1");
      assert.equal(stored?.minutes, 30);
    });
  });
});
