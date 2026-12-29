/**
 * The optional client hourly rate in schema 7: shared numeric validation with
 * engagements, absent-when-unset persistence, the edit clearing semantics,
 * pre-7 refusal and unchanged historical pricing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import { openStore, PersistenceError, type Store } from "../src/store.ts";
import { runOperation } from "../src/ops-api.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-rate-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** A schema-7 document with Birch Studio, no client rate, an 80 engagement and one confirmed hour at 80. */
function birchDocument(): Record<string, unknown> {
  return {
    schemaVersion: 7,
    clients: [
      {
        id: "client-1",
        name: "Birch Studio",
        background: "Design partner",
        contacts: "hello@birch.example",
        stakeholders: "",
        requirements: "",
        objectives: "Refresh the brand",
      },
    ],
    engagements: [
      {
        id: "engagement-1",
        clientId: "client-1",
        name: "Brand refresh",
        objectives: "",
        status: "active",
        hourlyRate: 80,
        roundingRule: "none",
      },
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [
      {
        id: 1,
        at: "2026-12-18T12:00:00.000Z",
        action: "create",
        targetKind: "client",
        targetId: "client-1",
      },
    ],
    nextActivityId: 2,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [
      {
        id: "time-1",
        date: "2026-12-18",
        clientId: "client-1",
        engagementId: "engagement-1",
        minutes: 60,
        kind: "build",
        type: "billable",
        rate: 80,
        roundingRule: "none",
        description: "Brand discovery session",
        invoiceNumber: "",
        state: "confirmed",
        source: "manual",
      },
    ],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, timeEntries: 2 },
  };
}

/** One JSON operation through the real envelope bytes. */
function operate(store: Store, operation: string, args: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
  return runOperation(store, () => new Date("2026-12-18T12:00:00.000Z"), bytes);
}

/** The client detail from `get_client`, parsed from its JSON body. */
function clientOf(store: Store, id: string): Record<string, unknown> {
  const reply = operate(store, "get_client", { clientId: id });
  assert.ok(!("then" in reply), "get_client is a synchronous reply");
  assert.equal(reply.status, 200, reply.body);
  return (
    JSON.parse(reply.body) as { result: { client: Record<string, unknown> } }
  ).result.client;
}

/** The stored client at `index`, read back from `workspace.json`. */
function savedClient(dir: string, index = 0): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
    clients: Record<string, unknown>[];
  };
  return doc.clients[index]!;
}

describe("the optional client hourly rate", () => {
  it("D1: opens a pre-change schema-7 workspace read-only with an unset client rate", async () => {
    const dir = tempDir();
    const original = `${JSON.stringify(birchDocument(), null, 2)}\n`;
    writeFileSync(storePath(dir), original, "utf8");
    const store = await openStore(dir);
    try {
      const snapshot = store.snapshot();
      const client = snapshot.clients[0]!;
      assert.equal(client.id, "client-1");
      assert.equal(client.name, "Birch Studio");
      assert.equal("hourlyRate" in client, false, "no rate is invented for the client");
      assert.equal(clientOf(store, "client-1").name, "Birch Studio");
      const engagement = snapshot.engagements[0]!;
      assert.equal(engagement.id, "engagement-1");
      assert.equal(engagement.hourlyRate, 80);
      const entry = (snapshot.timeEntries ?? [])[0]!;
      assert.equal(entry.id, "time-1");
      assert.equal(entry.amount, 80);
      assert.equal(entry.hours, 1);
      assert.equal((snapshot.activity ?? [])[0]!.id, 1);
      assert.equal(readFileSync(storePath(dir), "utf8"), original, "opening rewrites nothing");
    } finally {
      await store.close();
    }
  });

  it("D2: persists 120.25 across a contact-only edit, keeps zero and removes the rate on null", async () => {
    const dir = tempDir();
    writeFileSync(storePath(dir), JSON.stringify(birchDocument()), "utf8");
    const opened = await openStore(dir);
    let id: string;
    try {
      const created = await opened.createClient({ name: "Birch Studio", hourlyRate: 120.25 });
      id = created.id;
      assert.equal(created.hourlyRate, 120.25);
      const edited = await opened.updateClient(id, { contacts: "studio@birch.example" });
      assert.equal(edited.hourlyRate, 120.25);
      assert.equal(edited.contacts, "studio@birch.example");
    } finally {
      await opened.close();
    }
    assert.equal(savedClient(dir, 1).hourlyRate, 120.25);
    const reopened = await openStore(dir);
    try {
      const client = reopened.snapshot().clients.find((c) => c.id === id)!;
      assert.equal(client.hourlyRate, 120.25);
      assert.equal(client.contacts, "studio@birch.example");
      assert.equal(clientOf(reopened, id).contacts, "studio@birch.example");
      const zero = await reopened.updateClient(id, { hourlyRate: 0 });
      assert.equal(zero.hourlyRate, 0);
      assert.equal("hourlyRate" in zero, true, "zero is a real rate, not an absent one");
    } finally {
      await reopened.close();
    }
    assert.equal(Object.is(savedClient(dir, 1).hourlyRate, 0), true);
    const zeroed = await openStore(dir);
    try {
      const client = zeroed.snapshot().clients.find((c) => c.id === id)!;
      assert.equal(client.hourlyRate, 0);
      const cleared = await zeroed.updateClient(id, { hourlyRate: null });
      assert.equal("hourlyRate" in cleared, false);
      assert.equal("hourlyRate" in zeroed.snapshot().clients.find((c) => c.id === id)!, false);
    } finally {
      await zeroed.close();
    }
    assert.equal("hourlyRate" in savedClient(dir, 1), false, "an unset rate is omitted");
    const clearedStore = await openStore(dir);
    try {
      const client = clearedStore.snapshot().clients.find((c) => c.id === id)!;
      assert.equal("hourlyRate" in client, false);
    } finally {
      await clearedStore.close();
    }
  });

  it("D3: refuses an over-precise rate, leaving the stored rate and activity history unchanged", async () => {
    const dir = tempDir();
    const document = birchDocument();
    (document.clients as Record<string, unknown>[])[0]!.hourlyRate = 120;
    writeFileSync(storePath(dir), JSON.stringify(document), "utf8");
    const store = await openStore(dir);
    try {
      const history = structuredClone(store.snapshot().activity ?? []);
      await assert.rejects(
        store.updateClient("client-1", { hourlyRate: 12.345 }),
        (error: unknown) =>
          error instanceof ValidationError &&
          /hourlyRate/.test((error as Error).message) &&
          /two decimal places/.test((error as Error).message),
      );
      assert.deepEqual(store.snapshot().activity ?? [], history);
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      assert.equal(reopened.snapshot().clients[0]!.hourlyRate, 120);
      assert.deepEqual(reopened.snapshot().activity ?? [], birchDocument().activity);
    } finally {
      await reopened.close();
    }
  });

  it("refuses negative, nonnumeric and null stored client rates", async () => {
    for (const bad of [-1, "80", null, true]) {
      const dir = tempDir();
      const document = birchDocument();
      (document.clients as Record<string, unknown>[])[0]!.hourlyRate = bad;
      writeFileSync(storePath(dir), JSON.stringify(document), "utf8");
      await assert.rejects(openStore(dir), PersistenceError, `stored ${JSON.stringify(bad)}`);
    }
  });

  it("refuses a version-6 document carrying a client rate", async () => {
    const dir = tempDir();
    const document = birchDocument();
    document.schemaVersion = 6;
    delete document.settings;
    delete document.timeEntries;
    delete document.runningTimer;
    (document.clients as Record<string, unknown>[])[0]!.hourlyRate = 80;
    writeFileSync(storePath(dir), JSON.stringify(document), "utf8");
    await assert.rejects(openStore(dir), PersistenceError);
  });

  it("keeps omitted creation unset, preserves the rate on no-op edits and leaves pricing records alone", async () => {
    const store = await openStore(tempDir());
    try {
      const plain = await store.createClient({ name: "Alder Co" });
      assert.equal("hourlyRate" in plain, false);
      await assert.rejects(store.createClient({ name: "Bad Co", hourlyRate: -5 }), ValidationError);
      await assert.rejects(store.createClient({ name: "Bad Co", hourlyRate: 1.234 }), ValidationError);
      await assert.rejects(
        store.createClient({ name: "Bad Co", hourlyRate: null as never }),
        ValidationError,
      );
      const rated = await store.createClient({ name: "Cedar Co", hourlyRate: 80 });
      assert.equal(rated.hourlyRate, 80);
      const eventsBefore = (store.snapshot().activity ?? []).length;
      const same = await store.updateClient(rated.id, { hourlyRate: 80 });
      assert.equal(same.hourlyRate, 80);
      assert.equal((store.snapshot().activity ?? []).length, eventsBefore, "a no-op edit records nothing");
      const kept = await store.updateClient(rated.id, { name: "Cedar Studio" });
      assert.equal(kept.hourlyRate, 80, "omission preserves the stored rate");
      const engagement = await store.createEngagement({
        clientId: rated.id,
        name: "Support",
        hourlyRate: 80,
        roundingRule: "none",
      });
      const entry = await store.createTimeEntry({
        engagementId: engagement.id,
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Support session",
        state: "confirmed",
      });
      await store.updateClient(rated.id, { hourlyRate: 150, contacts: "new@cedar.example" });
      const after = await store.createTimeEntry({
        engagementId: engagement.id,
        date: "2026-12-19",
        minutes: 60,
        kind: "build",
        description: "Second session",
      });
      assert.equal(entry.amount, 80);
      assert.equal(after.amount, 80, "engagement pricing is untouched by the client rate");
      assert.equal(store.snapshot().engagements[0]!.hourlyRate, 80);
      await store.setArchived("client", rated.id, true);
      const archived = store.snapshot().clients.find((c) => c.id === rated.id)!;
      assert.equal(archived.hourlyRate, 150);
      assert.equal(archived.archived, true);
    } finally {
      await store.close();
    }
  });
});
