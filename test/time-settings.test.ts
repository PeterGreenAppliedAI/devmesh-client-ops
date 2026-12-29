/**
 * Engagement billing terms and workspace time settings in schema 7: legacy
 * version-6 opens stay read-only with in-memory defaults, successful saves
 * upgrade to schema 7, and settings edits are serialized, validated, unjournaled
 * and rolled back exactly like any other write.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "time-settings-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** A version-6 document whose engagement-1 carries its original five fields. */
function legacyDocument(): Record<string, unknown> {
  return {
    schemaVersion: 6,
    clients: [
      {
        id: "client-1",
        name: "Acme",
        background: "",
        contacts: "",
        stakeholders: "",
        requirements: "",
        objectives: "",
      },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active" },
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    nextIds: { clients: 2, engagements: 2 },
  };
}

/** One JSON operation through the real envelope bytes. */
function operate(store: Store, operation: string, args: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
  return runOperation(store, () => new Date("2026-12-18T12:00:00.000Z"), bytes);
}

/** The engagement detail from `get_engagement`, parsed from its JSON body. */
function engagementOf(store: Store, id: string): Record<string, unknown> {
  const reply = operate(store, "get_engagement", { engagementId: id });
  assert.ok(!("then" in reply), "get_engagement is a synchronous reply");
  assert.equal(reply.status, 200, reply.body);
  return (JSON.parse(reply.body) as { result: { engagement: Record<string, unknown> } }).result.engagement;
}

describe("engagement terms and time settings", () => {
  it("D1: opens a version-6 workspace without rewriting and projects defaults", async () => {
    const dir = tempDir();
    const original = `\n${JSON.stringify(legacyDocument(), null, 2)}\n`;
    writeFileSync(storePath(dir), original, "utf8");
    const store = await openStore(dir);
    try {
      const detail = engagementOf(store, "engagement-1");
      assert.equal(detail.hourlyRate, null);
      assert.equal(detail.roundingRule, "quarter_hour");
      assert.deepEqual(store.snapshot().settings, {
        weekly_target_hours: 25,
        idle_prompt_minutes: 90,
        invoice_prefix: "",
      });
      assert.equal(Object.isFrozen(store.snapshot().settings), true);
      assert.equal(readFileSync(storePath(dir), "utf8"), original);
    } finally {
      await store.close();
    }
  });

  it("D2: saves an hourly rate and rule, reopens at schema 7 and preserves the client", async () => {
    const dir = tempDir();
    writeFileSync(storePath(dir), JSON.stringify(legacyDocument()), "utf8");
    const store = await openStore(dir);
    try {
      await store.updateEngagement("engagement-1", { hourlyRate: 100, roundingRule: "half_hour" });
      assert.equal(engagementOf(store, "engagement-1").hourlyRate, 100);
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
      schemaVersion: number;
      engagements: Record<string, unknown>[];
    };
    assert.equal(saved.schemaVersion, 7);
    assert.equal(saved.engagements[0].clientId, "client-1");
    const reopened = await openStore(dir);
    try {
      const detail = engagementOf(reopened, "engagement-1");
      assert.equal(detail.hourlyRate, 100);
      assert.equal(detail.roundingRule, "half_hour");
      assert.equal(detail.clientId, "client-1");
    } finally {
      await reopened.close();
    }
  });

  it("clears a rate with null, preserves it on omission, and keeps a zero rate", async () => {
    const store = await openStore(tempDir());
    try {
      await store.createClient({ name: "Acme" });
      const created = await store.createEngagement({
        clientId: "client-1",
        name: "Build",
        hourlyRate: 100,
        roundingRule: "none",
      });
      assert.equal(created.hourlyRate, 100);
      const zero = await store.updateEngagement(created.id, { hourlyRate: 0 });
      assert.equal(zero.hourlyRate, 0);
      assert.equal(engagementOf(store, created.id).hourlyRate, 0);
      const kept = await store.updateEngagement(created.id, { name: "Renamed" });
      assert.equal(kept.hourlyRate, 0);
      const cleared = await store.updateEngagement(created.id, { hourlyRate: null });
      assert.equal("hourlyRate" in cleared, false);
      assert.equal(engagementOf(store, created.id).hourlyRate, null);
      await assert.rejects(
        store.updateEngagement(created.id, { hourlyRate: 3.456 }),
        (error: unknown) => error instanceof ValidationError && /hourlyRate/.test((error as Error).message),
      );
      await assert.rejects(
        store.updateEngagement(created.id, { hourlyRate: -1 }),
        ValidationError,
      );
      await assert.rejects(
        store.updateEngagement(created.id, { roundingRule: "day" as never }),
        ValidationError,
      );
    } finally {
      await store.close();
    }
  });

  it("D3: trims and clears settings, refuses a zero idle interval, and records no event", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    try {
      const saved = await store.updateTimeSettings({
        weekly_target_hours: 30,
        idle_prompt_minutes: 45,
        invoice_prefix: "  DEMO  ",
      });
      assert.deepEqual(saved, { weekly_target_hours: 30, idle_prompt_minutes: 45, invoice_prefix: "DEMO" });
      assert.deepEqual(store.snapshot().activity, [], "settings are not journaled");
      await assert.rejects(
        store.updateTimeSettings({ idle_prompt_minutes: 0 }),
        (error: unknown) => error instanceof ValidationError && /idle_prompt_minutes/.test((error as Error).message),
      );
      assert.equal(store.snapshot().settings?.idle_prompt_minutes, 45);
      await assert.rejects(store.updateTimeSettings({ weekly_target_hours: 0.5 }), ValidationError);
      await assert.rejects(store.updateTimeSettings({ invoice_prefix: "a\nb" }), ValidationError);
      const cleared = await store.updateTimeSettings({ invoice_prefix: "   " });
      assert.equal(cleared.invoice_prefix, "");
      assert.equal(cleared.weekly_target_hours, 30);
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().settings, {
        weekly_target_hours: 30,
        idle_prompt_minutes: 45,
        invoice_prefix: "",
      });
    } finally {
      await reopened.close();
    }
  });

  it("refuses malformed version-7 documents and legacy engagement terms", async () => {
    const base = legacyDocument();
    const atSeven = (overrides: Record<string, unknown>) => ({
      ...base,
      schemaVersion: 7,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
      timeEntries: [],
      runningTimer: null,
      ...overrides,
    });
    const bad: Record<string, unknown>[] = [
      atSeven({ settings: undefined }),
      atSeven({ settings: { weekly_target_hours: 0.5, idle_prompt_minutes: 90, invoice_prefix: "" } }),
      atSeven({ settings: { weekly_target_hours: 25, idle_prompt_minutes: 0, invoice_prefix: "" } }),
      atSeven({ settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" , extra: 1 } }),
      atSeven({ timeEntries: [{ id: "entry-1" }] }),
      atSeven({ runningTimer: { startedAt: "2026-12-18T12:00:00.000Z" } }),
    ];
    for (const document of bad) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(document), "utf8");
      await assert.rejects(openStore(dir), PersistenceError);
    }
    const legacyWithTerms = tempDir();
    const legacy = legacyDocument();
    (legacy.engagements as Record<string, unknown>[])[0].hourlyRate = 100;
    writeFileSync(storePath(legacyWithTerms), JSON.stringify(legacy), "utf8");
    await assert.rejects(openStore(legacyWithTerms), PersistenceError);
  });

  it("rolls back failed saves before and after rename, restoring the legacy bytes", async () => {
    const dir = tempDir();
    const original = JSON.stringify(legacyDocument());
    writeFileSync(storePath(dir), original, "utf8");
    let failRename = true;
    await assert.rejects(
      openStore(dir, {
        fs: {
          renameSync: (from: string, to: string) => {
            if (failRename) {
              failRename = false;
              throw new Error("simulated rename failure");
            }
            return renameSync(from, to);
          },
        },
      }).then(async (store) => {
        try {
          await store.updateTimeSettings({ weekly_target_hours: 40 });
        } finally {
          await store.close();
        }
      }),
      PersistenceError,
    );
    assert.equal(readFileSync(storePath(dir), "utf8"), original);

    let failFlush = true;
    const opened = await openStore(dir, {
      platform: "linux",
      fs: {
        fsyncDirectorySync: () => {
          if (failFlush) {
            failFlush = false;
            throw new Error("simulated directory flush failure");
          }
        },
      },
    });
    try {
      await assert.rejects(opened.updateTimeSettings({ weekly_target_hours: 40 }), PersistenceError);
      assert.equal(opened.snapshot().settings?.weekly_target_hours, 25);
      assert.equal(readFileSync(storePath(dir), "utf8"), original, "the legacy bytes are restored");
      const saved = await opened.updateTimeSettings({ weekly_target_hours: 40 });
      assert.equal(saved.weekly_target_hours, 40);
    } finally {
      await opened.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8")) as { schemaVersion: number };
    assert.equal(saved.schemaVersion, 7);
  });
});
