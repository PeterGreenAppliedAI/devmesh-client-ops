/**
 * The engagement-then-client hourly rate fallback in the durable time ledger:
 * D1 (Birch Studio at 120, Survey with its rate unset, repricing to 130 and
 * reopened projections), D2 (engagement precedence, zero and an explicit
 * override) and D3 (the real assistant `create_time_entry` after a stopped
 * 09:00–10:00 timer on the unset-rate engagement).
 *
 * Every scenario runs one temporary workspace store, reads the committed
 * `workspace.json` bytes for the mutually exclusive billing fields and reopens
 * the same directory for the projections a later process would see. D3 drives
 * the real MCP bridge and JSON endpoint over one mutable UTC clock, as
 * `test/ops-timer.test.ts` does.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";
import type { McpHarness } from "./mcp-harness.ts";
import { startHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-rate-pricing-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** The raw stored time entries, read back from the committed JSON document. */
function savedEntries(dir: string): Json[] {
  const doc = JSON.parse(readFileSync(storePath(dir), "utf8")) as { timeEntries: Json[] };
  return doc.timeEntries;
}

/** The stored entry with `id` in the committed document. */
function savedEntry(dir: string, id: string): Json {
  const found = savedEntries(dir).find((entry) => entry["id"] === id);
  assert.ok(found !== undefined, `time entry ${id} is stored`);
  return found;
}

/**
 * Birch Studio with an engagement-less-rate client at 120 and two engagements:
 * Build, carrying its own explicit rate, and Survey, whose rate is unset so the
 * client's rate is the fallback. Both use quarter-hour rounding.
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
    name: "Survey",
    roundingRule: "quarter_hour",
  });
}

describe("the engagement-then-client hourly rate fallback", () => {
  it("D1: stores inheritedRate from the client rate, reprices later entries and keeps earlier amounts", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await seeded(opened);
      const first = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "research",
        description: "Survey visit",
        state: "confirmed",
      });
      assert.equal(first["id"] as string, "time-1");
      assert.equal(first.rate, 120, "the client rate prices the entry");
      assert.equal(first.rateInherited, true);
      assert.equal(first.hours, 1);
      assert.equal(first.amount, 120);
      const raw = savedEntry(dir, "time-1");
      assert.equal("rate" in raw, false, "the manual entry stores no explicit rate");
      assert.equal(raw["inheritedRate"], 120);
      assert.equal("rateInherited" in raw, false, "the view distinction is never stored");

      await opened.updateClient("client-1", { hourlyRate: 130 });
      const second = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-19",
        minutes: 60,
        kind: "research",
        description: "Follow-up visit",
        state: "confirmed",
      });
      assert.equal(second.rate, 130, "the new client rate prices the second entry");
      assert.equal(second.amount, 130);
      assert.equal(savedEntry(dir, "time-2")["inheritedRate"], 130);
      assert.equal(savedEntry(dir, "time-1")["inheritedRate"], 120, "the first basis is untouched");
    } finally {
      await opened.close();
    }
    const reopened = await openStore(dir);
    try {
      const entries = reopened.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 2);
      assert.equal(entries[0]!.rate, 120);
      assert.equal(entries[0]!.amount, 120, "reopening returns the first amount 120");
      assert.equal(entries[0]!.rateInherited, true);
      assert.equal(entries[1]!.rate, 130);
      assert.equal(entries[1]!.amount, 130, "reopening returns the second amount 130");
      assert.equal(entries[1]!.rateInherited, true);
    } finally {
      await reopened.close();
    }
  });

  it("D2: an engagement rate wins, a zero engagement prices at zero and an explicit override is kept", async () => {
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
      assert.equal(build.rate, 80, "the engagement rate beats the client rate");
      assert.equal(build.amount, 80);
      assert.equal(build.rateInherited, true);
      assert.equal(savedEntry(dir, "time-1")["inheritedRate"], 80);
      assert.equal("rate" in savedEntry(dir, "time-1"), false);

      await opened.updateEngagement("engagement-1", { hourlyRate: 0 });
      const courtesy = await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Courtesy call",
        state: "confirmed",
      });
      assert.equal(courtesy.rate, 0, "a zero engagement rate is a real rate");
      assert.equal(courtesy.amount, 0);
      assert.equal(courtesy.rateInherited, true);
      assert.equal(savedEntry(dir, "time-2")["inheritedRate"], 0);

      const override = await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Overridden build",
        state: "confirmed",
        rate: 65,
      });
      assert.equal(override.rate, 65, "an explicit override wins over both parents");
      assert.equal(override.amount, 65);
      assert.equal("rateInherited" in override, false);
      const raw = savedEntry(dir, "time-3");
      assert.equal(raw["rate"], 65);
      assert.equal("inheritedRate" in raw, false);
    } finally {
      await opened.close();
    }
  });

  it("keeps zero, explicit null, a cleared client rate, rounding and global re-inheritance", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await seeded(opened);
      // A 50-minute quarter-hour entry at the client's 120 bills 0.75 h and $90.
      const rounded = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Survey notes",
        state: "confirmed",
      });
      assert.equal(rounded.hours, 0.75, "the engagement's quarter-hour rule rounds 50 minutes to 0.75 h");
      assert.equal(rounded.amount, 90);
      assert.equal(rounded.rate, 120);
      assert.equal(rounded.roundingRule, "quarter_hour");

      // An explicit entry zero and an explicit null are stored verbatim.
      const zero = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "Unpaid work",
        rate: 0,
      });
      assert.equal(zero.rate, 0);
      assert.equal(zero.amount, 0);
      assert.equal(savedEntry(dir, "time-2")["rate"], 0);
      assert.equal("inheritedRate" in savedEntry(dir, "time-2"), false);
      const cleared = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "build",
        description: "No rate yet",
        rate: null,
      });
      assert.equal(cleared.rate, null);
      assert.equal(cleared.amount, null);
      assert.equal(Object.is(savedEntry(dir, "time-3")["rate"], null), true);
      assert.equal("inheritedRate" in savedEntry(dir, "time-3"), false);

      // Clearing the client rate leaves an omitted-rate manual entry unpriced.
      await opened.updateClient("client-1", { hourlyRate: null });
      const unpriced = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 60,
        kind: "research",
        description: "No price anywhere",
      });
      assert.equal(unpriced.rate, null, "neither parent carries a rate");
      assert.equal(unpriced.amount, null);
      assert.equal(unpriced.rateInherited, true);
      assert.equal(savedEntry(dir, "time-4")["inheritedRate"], null);
      assert.equal("rate" in savedEntry(dir, "time-4"), false);

      // Restoring the client rate and re-inheriting an override keeps the saved rule.
      await opened.updateClient("client-1", { hourlyRate: 150 });
      await opened.updateEngagement("engagement-2", { roundingRule: "half_hour" });
      const overridden = await opened.createTimeEntry({
        engagementId: "engagement-2",
        date: "2026-12-18",
        minutes: 50,
        kind: "research",
        description: "Late override",
        rate: 65,
      });
      assert.equal(overridden.rate, 65);
      assert.equal(overridden.roundingRule, "half_hour");
      assert.equal(overridden.hours, 1, "half-hour rounding rounds 50 minutes to 1 h");
      assert.equal(savedEntry(dir, "time-5")["rate"], 65);
      const reinherited = await opened.updateTimeEntry("time-5", { inheritRate: true });
      assert.equal(reinherited.rate, 150, "re-inheriting takes the client rate the engagement lacks");
      assert.equal(reinherited.rateInherited, true);
      assert.equal(reinherited.roundingRule, "half_hour", "the saved rounding rule is kept");
      assert.equal(reinherited.hours, 1);
      assert.equal(reinherited.amount, 150);
      assert.equal(savedEntry(dir, "time-5")["inheritedRate"], 150);
      assert.equal("rate" in savedEntry(dir, "time-5"), false);

      // An ordinary edit after a parent change keeps the stored historical basis.
      await opened.updateClient("client-1", { hourlyRate: 200 });
      const edited = await opened.updateTimeEntry("time-5", { minutes: 30 });
      assert.equal(edited.rate, 150, "an ordinary edit never refreshes the inherited basis");
      assert.equal(edited.hours, 0.5, "half-hour rounding keeps 30 minutes at 0.5 h");
      assert.equal(edited.amount, 75, "0.5 h at the saved 150 basis is $75");
      assert.equal(savedEntry(dir, "time-5")["inheritedRate"], 150);
    } finally {
      await opened.close();
    }
  });
});

// ---- D3: the assistant operation after a stopped timer on the unset-rate engagement ----

interface FixedClock {
  readonly now: () => Date;
  readonly at: (hour: number, minute?: number) => void;
}

function fixedClock(startHour = 9, startMinute = 0): FixedClock {
  let instant = Date.UTC(2026, 11, 22, startHour, startMinute);
  return {
    now: () => new Date(instant),
    at: (hour, minute = 0) => {
      instant = Date.UTC(2026, 11, 22, hour, minute);
    },
  };
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0]!;
  assert.equal(block.type, "text");
  return block.text ?? "";
}

describe("D3: the assistant create inherits the client rate after a timer stop", () => {
  it("prices the timer draft and the assistant entry at the client's 120 and keeps both after parent edits", async () => {
    const clock = fixedClock(9, 0);
    const started = await startHarness({ now: clock.now, storeNow: clock.now });
    let copied = "";
    opened.push(started);
    try {
      await seeded(started.store);
      const args = { engagementId: "engagement-2" };
      const startedOutcome = await started.client.callTool({
        name: "start_timer",
        arguments: { ...args, kind: "research", note: "Survey shift" },
      });
      assert.notEqual(startedOutcome.isError, true, "the timer starts");

      clock.at(10, 0);
      const stoppedOutcome = await started.client.callTool({ name: "stop_timer", arguments: {} });
      assert.notEqual(stoppedOutcome.isError, true, "the timer stops");
      const stopped = JSON.parse(singleText(stoppedOutcome)) as { timeEntry: Json };
      assert.equal(stopped.timeEntry["source"], "timer");
      assert.equal(stopped.timeEntry["minutes"], 60);
      assert.equal(stopped.timeEntry["rate"], 120, "the timer draft carries the client rate");
      assert.equal(stopped.timeEntry["amount"], 120);
      const timerRaw = savedEntry(started.directory, stopped.timeEntry["id"] as string);
      assert.equal(timerRaw["rate"], 120, "a timer entry stores the resolved price on rate");
      assert.equal("inheritedRate" in timerRaw, false);

      const createdOutcome = await started.client.callTool({
        name: "create_time_entry",
        arguments: {
          engagementId: "engagement-2",
          date: "2026-12-22",
          minutes: 60,
          kind: "research",
          description: "Review figures",
        },
      });
      assert.notEqual(createdOutcome.isError, true, "the assistant create succeeds");
      const created = JSON.parse(singleText(createdOutcome)) as { timeEntry: Json };
      const entry = created.timeEntry;
      assert.equal(entry["source"], "assistant");
      assert.equal(entry["date"], "2026-12-22");
      assert.equal(entry["minutes"], 60);
      assert.equal(entry["kind"], "research");
      assert.equal(entry["description"], "Review figures");
      assert.equal(entry["rate"], 120, "the assistant entry inherits the client rate");
      assert.equal(entry["amount"], 120);
      const assistantRaw = savedEntry(started.directory, entry["id"] as string);
      assert.equal(assistantRaw["rate"], 120, "an assistant entry stores the resolved price on rate");
      assert.equal("inheritedRate" in assistantRaw, false);

      // Changing both parents afterwards leaves the copied prices alone.
      await started.store.updateClient("client-1", { hourlyRate: 130 });
      await started.store.updateEngagement("engagement-2", { hourlyRate: 90 });
      const afterTimer = savedEntry(started.directory, stopped.timeEntry["id"] as string);
      const afterAssistant = savedEntry(started.directory, entry["id"] as string);
      assert.equal(afterTimer["rate"], 120, "the timer record keeps its copied price");
      assert.equal(afterAssistant["rate"], 120, "the assistant record keeps its copied price");
      const projected = (started.store.snapshot().timeEntries ?? []).map((row) => ({
        id: row.id,
        rate: row.rate,
        amount: row.amount,
      }));
      assert.deepEqual(projected, [
        { id: "time-1", rate: 120, amount: 120 },
        { id: "time-2", rate: 120, amount: 120 },
      ]);
      copied = tempDir();
      writeFileSync(storePath(copied), readFileSync(storePath(started.directory)), "utf8");
    } finally {
      await started.close();
    }
    assert.ok(copied, "the workspace bytes were copied before cleanup");

    // Reopening the copied workspace returns the same historical projections.
    const reopened = await openStore(copied);
    try {
      const entries = reopened.snapshot().timeEntries ?? [];
      assert.equal(entries[0]!.rate, 120);
      assert.equal(entries[0]!.amount, 120);
      assert.equal(entries[1]!.rate, 120);
      assert.equal(entries[1]!.amount, 120);
    } finally {
      await reopened.close();
    }
  });
});
