/**
 * Optional hourly-rate limits in the schema-7 workspace time settings: a
 * schema-7 document without them opens without a rewrite, supplied bounds are
 * validated through the shared `rateBounds`, a null edit removes one bound, and
 * an invalid stored bound or edit leaves the document, snapshot, counters,
 * activity and billing records exactly as they were.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import { openStore, PersistenceError, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-limit-settings-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** The three required settings every schema-7 document carries. */
const BASE_SETTINGS = { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" };

/** A schema-7 document whose one engagement is priced at 40 with one activity event. */
function boundedDocument(settings: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 7,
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
      {
        id: "engagement-1",
        clientId: "client-1",
        name: "Retainer",
        objectives: "",
        status: "active",
        hourlyRate: 40,
        roundingRule: "none",
      },
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [
      { id: 1, at: "2026-12-18T12:00:00.000Z", action: "create", targetKind: "engagement", targetId: "engagement-1" },
    ],
    nextActivityId: 2,
    settings: { ...BASE_SETTINGS, ...settings },
    timeEntries: [
      {
        id: "time-1",
        date: "2026-12-18",
        clientId: "client-1",
        engagementId: "engagement-1",
        minutes: 60,
        kind: "build",
        type: "billable",
        rate: 40,
        roundingRule: "none",
        description: "Retainer session",
        invoiceNumber: "",
        state: "confirmed",
        source: "manual",
      },
    ],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, timeEntries: 2 },
  };
}

/** Write a document with the shared trailing newline and return its exact bytes. */
function writeDocument(dir: string, document: Record<string, unknown>): string {
  const text = `${JSON.stringify(document, null, 2)}\n`;
  writeFileSync(storePath(dir), text, "utf8");
  return text;
}

/** The stored `settings` object read back from `workspace.json`. */
function savedSettings(dir: string): Record<string, unknown> {
  const document = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
    schemaVersion: number;
    settings: Record<string, unknown>;
  };
  return document.settings;
}

/** The stored document's schema version. */
function savedSchema(dir: string): number {
  return (JSON.parse(readFileSync(storePath(dir), "utf8")) as { schemaVersion: number }).schemaVersion;
}

/** A detached copy of the committed snapshot, for an unchanged-state comparison. */
function stateOf(store: Store): Record<string, unknown> {
  const snapshot = store.snapshot();
  return JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
}

describe("optional hourly-rate limits in the workspace settings", () => {
  it("D1: opens a settings document with only the three required keys without a rewrite", async () => {
    const dir = tempDir();
    const original = writeDocument(dir, boundedDocument());
    const store = await openStore(dir);
    try {
      const settings = store.snapshot().settings!;
      assert.equal(settings.weekly_target_hours, 25);
      assert.equal(settings.idle_prompt_minutes, 90);
      assert.equal(settings.invoice_prefix, "");
      assert.equal("lowest_hourly_rate" in settings, false, "an absent bound stays absent");
      assert.equal("highest_hourly_rate" in settings, false, "an absent bound stays absent");
      assert.equal(Object.isFrozen(settings), true);
      assert.equal(readFileSync(storePath(dir), "utf8"), original, "opening rewrites no byte");
    } finally {
      await store.close();
    }
  });

  it("D1: saves both bounds in schema 7 and preserves the three required values on reopen", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument());
    const store = await openStore(dir);
    try {
      const saved = await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      assert.deepEqual(saved, { ...BASE_SETTINGS, lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      assert.deepEqual(store.snapshot().settings, saved);
      assert.equal(Object.isFrozen(store.snapshot().settings), true);
      assert.equal(Object.isFrozen(store.snapshot().settings!.lowest_hourly_rate), true);
    } finally {
      await store.close();
    }
    assert.equal(savedSchema(dir), 7);
    assert.deepEqual(savedSettings(dir), { ...BASE_SETTINGS, lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().settings, {
        ...BASE_SETTINGS,
        lowest_hourly_rate: 50,
        highest_hourly_rate: 150,
      });
    } finally {
      await reopened.close();
    }
  });

  it("D2: refuses a reversed pair with the shared message and keeps the document bytes", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument({ lowest_hourly_rate: 50, highest_hourly_rate: 150 }));
    const store = await openStore(dir);
    let bytes = "";
    try {
      bytes = readFileSync(storePath(dir), "utf8");
      const before = stateOf(store);
      await assert.rejects(
        store.updateTimeSettings({ lowest_hourly_rate: 151, invoice_prefix: "NEW" }),
        (error: unknown) =>
          error instanceof ValidationError &&
          (error as Error).message === "Lowest hourly rate cannot exceed Highest hourly rate.",
      );
      assert.equal(readFileSync(storePath(dir), "utf8"), bytes);
      assert.deepEqual(stateOf(store), before);
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      const settings = reopened.snapshot().settings!;
      assert.equal(settings.invoice_prefix, "");
      assert.equal(settings.lowest_hourly_rate, 50);
      assert.equal(settings.highest_hourly_rate, 150);
    } finally {
      await reopened.close();
    }
  });

  it("D2: refuses a bound above the shared ceiling and reports the permitted range", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument({ lowest_hourly_rate: 50, highest_hourly_rate: 150 }));
    const store = await openStore(dir);
    try {
      const bytes = readFileSync(storePath(dir), "utf8");
      const before = stateOf(store);
      await assert.rejects(
        store.updateTimeSettings({ highest_hourly_rate: 10000.01 }),
        (error: unknown) =>
          error instanceof ValidationError &&
          (error as Error).message ===
            "Highest hourly rate: Enter a dollar amount from $0.00 to $10,000.00 with at most two decimal places.",
      );
      assert.equal(readFileSync(storePath(dir), "utf8"), bytes);
      assert.deepEqual(stateOf(store), before);
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      assert.equal(reopened.snapshot().settings!.lowest_hourly_rate, 50);
      assert.equal(reopened.snapshot().settings!.highest_hourly_rate, 150);
    } finally {
      await reopened.close();
    }
  });

  it("D3: clears only the lowest bound, stores zero as the highest, and keeps the engagement and activity", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument({ lowest_hourly_rate: 50, highest_hourly_rate: 150 }));
    const original = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
      activity: Record<string, unknown>[];
    };
    const activityBefore = original.activity;
    const store = await openStore(dir);
    try {
      const saved = await store.updateTimeSettings({ lowest_hourly_rate: null, highest_hourly_rate: 0 });
      assert.deepEqual(saved, { ...BASE_SETTINGS, highest_hourly_rate: 0 });
      assert.equal("lowest_hourly_rate" in saved, false);
      assert.equal(saved.highest_hourly_rate, 0);
      assert.deepEqual(store.snapshot().activity, activityBefore, "settings are not journaled");
      assert.equal(store.snapshot().engagements[0]!.hourlyRate, 40);
    } finally {
      await store.close();
    }
    const saved = savedSettings(dir);
    assert.equal("lowest_hourly_rate" in saved, false, "the cleared bound is absent from the document");
    assert.equal(saved.highest_hourly_rate, 0, "an explicit zero survives");
    assert.equal(saved.weekly_target_hours, 25);
    const reopened = await openStore(dir);
    try {
      const settings = reopened.snapshot().settings!;
      assert.equal("lowest_hourly_rate" in settings, false);
      assert.equal(settings.highest_hourly_rate, 0);
      assert.equal(reopened.snapshot().engagements[0]!.hourlyRate, 40);
      assert.deepEqual(reopened.snapshot().activity, activityBefore);
    } finally {
      await reopened.close();
    }
  });

  it("replaces both bounds simultaneously across the previous range and accepts equal bounds and the ceiling", async () => {
    const store = await openStore(tempDir());
    try {
      const first = await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      assert.deepEqual(first, { ...BASE_SETTINGS, lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      const moved = await store.updateTimeSettings({ lowest_hourly_rate: 200, highest_hourly_rate: 300 });
      assert.deepEqual(moved, { ...BASE_SETTINGS, lowest_hourly_rate: 200, highest_hourly_rate: 300 });
      const equal = await store.updateTimeSettings({ lowest_hourly_rate: 100, highest_hourly_rate: 100 });
      assert.equal(equal.lowest_hourly_rate, 100);
      assert.equal(equal.highest_hourly_rate, 100);
      const ceiling = await store.updateTimeSettings({ lowest_hourly_rate: 0, highest_hourly_rate: 10000 });
      assert.equal(ceiling.lowest_hourly_rate, 0);
      assert.equal(ceiling.highest_hourly_rate, 10000);
      const zeroes = await store.updateTimeSettings({ lowest_hourly_rate: 0, highest_hourly_rate: 0 });
      assert.equal(zeroes.lowest_hourly_rate, 0);
      assert.equal(zeroes.highest_hourly_rate, 0);
    } finally {
      await store.close();
    }
  });

  it("merges queued one-sided edits against the latest committed settings", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument());
    const store = await openStore(dir);
    try {
      await Promise.all([
        store.updateTimeSettings({ lowest_hourly_rate: 50 }),
        store.updateTimeSettings({ highest_hourly_rate: 150 }),
      ]);
      const settings = store.snapshot().settings!;
      assert.equal(settings.lowest_hourly_rate, 50);
      assert.equal(settings.highest_hourly_rate, 150);
      const next = await store.updateTimeSettings({ lowest_hourly_rate: 75 });
      assert.equal(next.lowest_hourly_rate, 75, "the other committed side is preserved");
      assert.equal(next.highest_hourly_rate, 150);
    } finally {
      await store.close();
    }
  });

  it("keeps absent keys on omission and clears each bound independently or together", async () => {
    const store = await openStore(tempDir());
    try {
      const untouched = await store.updateTimeSettings({ invoice_prefix: "DEMO" });
      assert.equal("lowest_hourly_rate" in untouched, false);
      assert.equal("highest_hourly_rate" in untouched, false);
      const both = await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
      assert.equal(both.lowest_hourly_rate, 50);
      const lowCleared = await store.updateTimeSettings({ lowest_hourly_rate: null });
      assert.equal("lowest_hourly_rate" in lowCleared, false);
      assert.equal(lowCleared.highest_hourly_rate, 150);
      const highCleared = await store.updateTimeSettings({ highest_hourly_rate: null });
      assert.equal("highest_hourly_rate" in highCleared, false);
      assert.equal("lowest_hourly_rate" in highCleared, false);
      const bothAgain = await store.updateTimeSettings({ lowest_hourly_rate: 20, highest_hourly_rate: 40 });
      assert.equal(bothAgain.lowest_hourly_rate, 20);
      const clearedTogether = await store.updateTimeSettings({ lowest_hourly_rate: null, highest_hourly_rate: null });
      assert.equal("lowest_hourly_rate" in clearedTogether, false);
      assert.equal("highest_hourly_rate" in clearedTogether, false);
      const omitted = await store.updateTimeSettings({ lowest_hourly_rate: undefined });
      assert.equal("lowest_hourly_rate" in omitted, false, "an undefined edit value is an omission");
    } finally {
      await store.close();
    }
  });

  it("refuses every invalid supplied bound and keeps the committed state and bytes", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument({ lowest_hourly_rate: 50, highest_hourly_rate: 150 }));
    const store = await openStore(dir);
    try {
      const bytes = readFileSync(storePath(dir), "utf8");
      const before = stateOf(store);
      const badLowest: unknown[] = [-1, 0.001, 1.234, 10000.01, 151];
      for (const value of badLowest) {
        await assert.rejects(
          store.updateTimeSettings({ lowest_hourly_rate: value as number }),
          ValidationError,
        );
      }
      const badHighest: unknown[] = [-1, 0.001, 1.234, 10000.01, 49];
      for (const value of badHighest) {
        await assert.rejects(
          store.updateTimeSettings({ highest_hourly_rate: value as number }),
          ValidationError,
        );
      }
      await assert.rejects(
        store.updateTimeSettings({ lowest_hourly_rate: "50" as unknown as number }),
        ValidationError,
      );
      await assert.rejects(
        store.updateTimeSettings({ lowest_hourly_rate: 50, extra: 1 } as never),
        (error: unknown) =>
          error instanceof ValidationError &&
          (error as Error).message === 'settings has unsupported field "extra"',
      );
      await assert.rejects(
        store.updateTimeSettings({ weekly_target_hours: null as unknown as number }),
        ValidationError,
      );
      assert.equal(readFileSync(storePath(dir), "utf8"), bytes);
      assert.deepEqual(stateOf(store), before);
    } finally {
      await store.close();
    }
  });

  it("refuses non-finite bounds through the edit API and the validator", async () => {
    const dir = tempDir();
    writeDocument(dir, boundedDocument({ lowest_hourly_rate: 50, highest_hourly_rate: 150 }));
    const store = await openStore(dir);
    try {
      const bytes = readFileSync(storePath(dir), "utf8");
      const before = stateOf(store);
      for (const value of [Infinity, -Infinity, NaN]) {
        await assert.rejects(store.updateTimeSettings({ lowest_hourly_rate: value }), ValidationError);
        await assert.rejects(store.updateTimeSettings({ highest_hourly_rate: value }), ValidationError);
      }
      assert.equal(readFileSync(storePath(dir), "utf8"), bytes);
      assert.deepEqual(stateOf(store), before);
    } finally {
      await store.close();
    }
  });

  it("refuses malformed stored bounds as a PersistenceError without rewriting the document", async () => {
    const malformed: Record<string, unknown>[] = [
      { lowest_hourly_rate: null },
      { highest_hourly_rate: null },
      { lowest_hourly_rate: "50" },
      { highest_hourly_rate: "150" },
      { lowest_hourly_rate: -1 },
      { highest_hourly_rate: -1 },
      { lowest_hourly_rate: 0.001 },
      { highest_hourly_rate: 1.234 },
      { lowest_hourly_rate: 10000.01 },
      { highest_hourly_rate: 10000.01 },
      { lowest_hourly_rate: 151, highest_hourly_rate: 150 },
      { lowest_hourly_rate: 50, unknown_limit: 1 },
    ];
    for (const settings of malformed) {
      const dir = tempDir();
      const original = writeDocument(dir, boundedDocument(settings));
      await assert.rejects(
        openStore(dir),
        (error: unknown) =>
          error instanceof PersistenceError && /^Stored settings are invalid/.test((error as Error).message),
      );
      assert.equal(readFileSync(storePath(dir), "utf8"), original, "a refused open rewrites nothing");
    }
  });
});
