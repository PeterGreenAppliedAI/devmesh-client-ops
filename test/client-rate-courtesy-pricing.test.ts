/**
 * D2 as literally worded: Birch Studio at 120 with a Build engagement at its own
 * 80, a separate Courtesy engagement priced at zero, and an explicit override of
 * 65 on Build. The merged `client-rate-pricing.test.ts` exercises zero by
 * changing Build's rate, so this companion scenario keeps every engagement's own
 * rate in place and checks the stored billing shape, the projections and the
 * reopened workspace.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";

type Json = Record<string, unknown>;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-rate-courtesy-"));
  roots.push(dir);
  return dir;
}

function savedEntries(dir: string): Json[] {
  const doc = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")) as { timeEntries: Json[] };
  return doc.timeEntries;
}

function savedEntry(dir: string, id: string): Json {
  const found = savedEntries(dir).find((entry) => entry["id"] === id);
  assert.ok(found !== undefined, `time entry ${id} is stored`);
  return found;
}

/**
 * Birch Studio at 120 with Build at 80, Courtesy at zero and Survey left unset
 * so the client's rate is the only fallback. All three use quarter-hour
 * rounding.
 */
async function seeded(store: Store): Promise<void> {
  await store.createClient({ name: "Birch Studio", hourlyRate: 120 });
  await store.createEngagement({
    clientId: "client-1",
    name: "Build",
    hourlyRate: 80,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({
    clientId: "client-1",
    name: "Courtesy",
    hourlyRate: 0,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({
    clientId: "client-1",
    name: "Survey",
    roundingRule: "quarter_hour",
  });
}

describe("D2 with a separate zero-priced engagement beside the 80 one", () => {
  it("prices Build at 80, Courtesy at zero, an explicit override at 65 and Survey from the client", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await seeded(opened);

      const build = await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Build session",
        state: "confirmed",
      });
      assert.equal(build.rate, 80, "Build keeps its own 80 over the client's 120");
      assert.equal(build.amount, 80);
      assert.equal(build.rateInherited, true);
      assert.equal(savedEntry(dir, "time-1")["inheritedRate"], 80);
      assert.equal("rate" in savedEntry(dir, "time-1"), false);

      const courtesy = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Courtesy call",
        state: "confirmed",
      });
      assert.equal(courtesy.rate, 0, "a zero engagement rate beats the client's 120");
      assert.equal(courtesy.amount, 0);
      assert.equal(courtesy.rateInherited, true);
      assert.equal(savedEntry(dir, "time-2")["inheritedRate"], 0, "zero is stored as a real basis");
      assert.equal("rate" in savedEntry(dir, "time-2"), false);

      const override = await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Overridden build",
        state: "confirmed",
        rate: 65,
      });
      assert.equal(override.rate, 65, "an explicit override wins over the engagement's 80");
      assert.equal(override.amount, 65);
      assert.equal("rateInherited" in override, false);
      assert.equal(savedEntry(dir, "time-3")["rate"], 65);
      assert.equal("inheritedRate" in savedEntry(dir, "time-3"), false);

      const survey = await opened.createTimeEntry({
        engagementId: "engagement-3",
        date: "2026-12-18",
        minutes: 60,
        kind: "research",
        description: "Survey visit",
        state: "confirmed",
      });
      assert.equal(survey.rate, 120, "the unset engagement falls back to the client's 120");
      assert.equal(survey.amount, 120);
      assert.equal(savedEntry(dir, "time-4")["inheritedRate"], 120);

      // The separate 80, zero, 65 and 120 bases do not disturb one another.
      assert.deepEqual(
        savedEntries(dir).map((entry) => ({
          id: entry["id"],
          inheritedRate: entry["inheritedRate"],
          rate: entry["rate"],
        })),
        [
          { id: "time-1", inheritedRate: 80, rate: undefined },
          { id: "time-2", inheritedRate: 0, rate: undefined },
          { id: "time-3", inheritedRate: undefined, rate: 65 },
          { id: "time-4", inheritedRate: 120, rate: undefined },
        ],
      );
    } finally {
      await opened.close();
    }

    const reopened = await openStore(dir);
    try {
      const entries = reopened.snapshot().timeEntries ?? [];
      assert.deepEqual(
        entries.map((entry) => ({ id: entry.id, rate: entry.rate, amount: entry.amount })),
        [
          { id: "time-1", rate: 80, amount: 80 },
          { id: "time-2", rate: 0, amount: 0 },
          { id: "time-3", rate: 65, amount: 65 },
          { id: "time-4", rate: 120, amount: 120 },
        ],
      );
    } finally {
      await reopened.close();
    }
  });

  it("keeps the zero engagement's price after the client rate changes", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await seeded(opened);
      await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Courtesy call",
        state: "confirmed",
      });
      await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Build session",
        state: "confirmed",
      });
      await opened.updateClient("client-1", { hourlyRate: 130 });
      const entries = opened.snapshot().timeEntries ?? [];
      assert.equal(entries[0]!.rate, 0, "Courtesy still bills zero after the client rate moves");
      assert.equal(entries[0]!.amount, 0);
      assert.equal(entries[1]!.rate, 80, "Build still bills its own 80");
      assert.equal(entries[1]!.amount, 80);
    } finally {
      await opened.close();
    }
  });
});
