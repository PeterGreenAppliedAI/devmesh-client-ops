/**
 * The recorded hourly price of a time entry is the value its own `rate` or
 * `inheritedRate` field holds: repeating that number leaves the billing basis
 * intact, while a different number is a price change. These fixtures start
 * independently through the real store, reprice the engagement and set the
 * workspace bounds, then read the mutation result, the committed document and
 * the reopened snapshot.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
const stores: Store[] = [];
after(async () => {
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-recorded-rate-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** One raw stored entry read back from the committed document. */
function savedEntry(dir: string, index = 0): Record<string, unknown> {
  return (JSON.parse(readFileSync(storePath(dir), "utf8")) as { timeEntries: Record<string, unknown>[] }).timeEntries[index]!;
}

/** True when the raw stored record carries the named billing field. */
function hasField(entry: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(entry, field);
}

/**
 * The independent fixture of the issue: an unlocked confirmed billable manual
 * entry `time-1` for 60 minutes with quarter-hour rounding and description
 * `Planning`, created while its engagement charges $40, then the engagement is
 * repriced to $125 and the workspace bounds become $50 and $150.
 */
async function recordedFixture(): Promise<{ readonly store: Store; readonly dir: string }> {
  const dir = tempDir();
  const store = await openStore(dir);
  stores.push(store);
  await store.createClient({ name: "Acme" });
  await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 40, roundingRule: "quarter_hour" });
  const created = await store.createTimeEntry({
    engagementId: "engagement-1",
    date: "2026-12-18",
    minutes: 60,
    kind: "prep",
    type: "billable",
    description: "Planning",
    state: "confirmed",
  });
  assert.equal(created.id, "time-1");
  assert.equal(created.rate, 40, "the entry recorded the engagement's $40 at creation");
  assert.equal(created.rateInherited, true, "an omitted rate records an inherited basis");
  await store.updateEngagement("engagement-1", { hourlyRate: 125 });
  await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
  return { store, dir };
}

describe("repeating and changing a time entry's recorded price", () => {
  it("D1: repeating the inherited $40 with a description edit succeeds and keeps the inherited basis", async () => {
    const { store, dir } = await recordedFixture();
    const view = await store.updateTimeEntry("time-1", { description: "Planning revised", rate: 40 });
    assert.equal(view.description, "Planning revised", "the other supplied edit is applied");
    assert.equal(view.rate, 40, "the projection shows the effective rate");
    assert.equal(view.rateInherited, true, "the repeated number keeps the inherited billing basis");
    assert.equal(view.hours, 1, "one hour of quarter-hour rounded work");
    assert.equal(view.amount, 40, "one hour at $40.00 is $40.00");

    const raw = savedEntry(dir);
    assert.equal(raw["description"], "Planning revised");
    assert.equal(raw["inheritedRate"], 40, "the sole stored pricing field is the inherited basis");
    assert.equal(hasField(raw, "rate"), false, "no explicit rate field is introduced");
    assert.equal("hours" in raw, false, "hours stay derived, never stored");
    assert.equal("amount" in raw, false, "amount stays derived, never stored");

    await store.close();
    const reopened = await openStore(dir);
    stores.push(reopened);
    const snapshotEntry = (reopened.snapshot().timeEntries ?? [])[0]!;
    assert.equal(snapshotEntry.description, "Planning revised");
    assert.equal(snapshotEntry.rate, 40);
    assert.equal(snapshotEntry.rateInherited, true);
    assert.equal(snapshotEntry.hours, 1);
    assert.equal(snapshotEntry.amount, 40);
  });

  it("accepts a rate-only repetition of the recorded inherited number", async () => {
    const { store, dir } = await recordedFixture();
    const view = await store.updateTimeEntry("time-1", { rate: 40 });
    assert.equal(view.rate, 40);
    assert.equal(view.rateInherited, true, "a rate-only repetition is a successful edit");
    assert.equal(view.amount, 40);
    const raw = savedEntry(dir);
    assert.equal(raw["inheritedRate"], 40);
    assert.equal(hasField(raw, "rate"), false);
    assert.equal(raw["description"], "Planning");
  });
});
