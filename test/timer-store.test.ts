/**
 * The one persisted stopwatch: start, pause, resume, stop, replacement and end
 * correction through the store's serialized commit path, against real temporary
 * workspaces, an injected mutable clock and close/reopen cycles.
 */
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError, PersistenceError, ValidationError } from "../src/model.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "timer-store-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** The local calendar day of a canonical UTC instant, as the store derives it. */
function localDay(instant: string): string {
  const date = new Date(instant);
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** A mutable clock: `set` moves the instant every queued mutation reads. */
interface Clock {
  set(instant: string): void;
  now: () => Date;
}

function clock(start: string): Clock {
  let current = Date.parse(start);
  return {
    set(instant: string) {
      current = Date.parse(instant);
    },
    now: () => new Date(current),
  };
}

/** A counting and optionally failing file-system adapter. */
function guardFs(failRename: () => boolean = () => false) {
  let renames = 0;
  return {
    renames: () => renames,
    fs: {
      existsSync: (path: string) => existsSync(path),
      mkdirSync: (path: string, options: { recursive: true }) => mkdirSync(path, options),
      realpathSync: (path: string) => realpathSync(path),
      readFileSync: ((path: string, encoding?: "utf8") =>
        encoding === undefined
          ? new Uint8Array(readFileSync(path))
          : (readFileSync(path, "utf8") as string)) as (
        path: string,
        encoding?: "utf8",
      ) => string | Uint8Array,
      openSync: (path: string, flags: "wx" | "r") => openSync(path, flags),
      writeSync: (fd: number, data: Uint8Array) => writeSync(fd, data),
      fsyncSync: (fd: number) => fsyncSync(fd),
      closeSync: (fd: number) => closeSync(fd),
      renameSync: (from: string, to: string) => {
        if (failRename()) throw new Error("simulated rename failure");
        renames += 1;
        renameSync(from, to);
      },
      unlinkSync: (path: string) => unlinkSync(path),
    },
  };
}

/** One client, two engagements and one project under the first engagement. */
async function seeded(dir = tempDir(), tick = clock("2026-12-18T09:00:00.000Z")) {
  const store = await openStore(dir, { now: tick.now });
  await store.createClient({ name: "North" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({ clientId: "client-1", name: "Support" });
  await store.createProject({ engagementId: "engagement-1", name: "Workshop" });
  return { store, dir, tick };
}

/**
 * The otherwise valid schema-7 North/Retainer workspace the timer cases share:
 * valid settings, empty collections, one client, one engagement and the given
 * `runningTimer` value. Passing `undefined` omits the property when serialized.
 */
function base(runningTimer: unknown) {
  return {
    schemaVersion: 7,
    clients: [
      { id: "client-1", name: "North", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" },
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [],
    runningTimer,
    nextIds: { clients: 2, engagements: 2 },
  };
}

describe("the persisted stopwatch", () => {
  it("D1: keeps the paused session across reopen and reports 30 elapsed minutes at 09:45", async () => {
    const dir = tempDir();
    const tick = clock("2026-12-18T09:00:00.000Z");
    const first = await openStore(dir, { now: tick.now });
    await first.createClient({ name: "North" });
    await first.createEngagement({
      clientId: "client-1",
      name: "Retainer",
      hourlyRate: 100,
      roundingRule: "quarter_hour",
    });
    await first.createProject({ engagementId: "engagement-1", name: "Workshop" });
    try {
      const started = await first.startTimer({
        projectId: "project-1",
        note: "Navigation research",
      });
      assert.equal(started.kind, "research");
      assert.equal(started.note, "Navigation research");
      assert.equal(started.clientId, "client-1");
      assert.equal(started.engagementId, "engagement-1");
      assert.equal(started.projectId, "project-1");
      assert.equal(started.startedAt, "2026-12-18T09:00:00.000Z");
      assert.equal(started.paused, false);
      assert.equal(started.elapsedMinutes, 0);
      tick.set("2026-12-18T09:10:00.000Z");
      const paused = await first.pauseTimer();
      assert.equal(paused.paused, true);
      assert.equal(paused.elapsedMs, 10 * 60_000);
    } finally {
      await first.close();
    }
    tick.set("2026-12-18T09:20:00.000Z");
    const second = await openStore(dir, { now: tick.now });
    try {
      const view = second.getRunningTimer(new Date("2026-12-18T09:20:00.000Z"));
      assert.notEqual(view, null);
      assert.equal(view?.note, "Navigation research");
      assert.equal(view?.paused, true);
      assert.equal(view?.elapsedMs, 10 * 60_000);
      assert.equal(view?.elapsedMinutes, 10);
      tick.set("2026-12-18T09:25:00.000Z");
      const resumed = await second.resumeTimer();
      assert.equal(resumed.paused, false);
      assert.equal(resumed.elapsedMs, 10 * 60_000);
    } finally {
      await second.close();
    }
    tick.set("2026-12-18T09:45:00.000Z");
    const third = await openStore(dir, { now: tick.now });
    try {
      const view = third.getRunningTimer(new Date("2026-12-18T09:45:00.000Z"));
      assert.equal(view?.note, "Navigation research");
      assert.equal(view?.kind, "research");
      assert.equal(view?.elapsedMs, 30 * 60_000);
      assert.equal(view?.elapsedMinutes, 30);
      assert.equal(view?.paused, false);
      const frozen = third.snapshot().runningTimer;
      assert.equal(frozen?.startedAt, "2026-12-18T09:00:00.000Z");
      assert.equal(Object.isFrozen(frozen), true);
    } finally {
      await third.close();
    }
  });

  it("D2: starting engagement-2 saves time-1 as a 30-minute project-1 timer draft", async () => {
    const { store, dir, tick } = await seeded();
    try {
      await store.startTimer({ projectId: "project-1", note: "Navigation research" });
      tick.set("2026-12-18T09:10:00.000Z");
      await store.pauseTimer();
      tick.set("2026-12-18T09:25:00.000Z");
      await store.resumeTimer();
      tick.set("2026-12-18T09:45:00.000Z");
      const replaced = await store.startTimer({ engagementId: "engagement-2" });
      assert.equal(replaced.engagementId, "engagement-2");
      assert.equal(replaced.startedAt, "2026-12-18T09:45:00.000Z");
      assert.equal(replaced.paused, false);
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      const entry = entries[0];
      assert.equal(entry.id, "time-1");
      assert.equal(entry.minutes, 30);
      assert.equal(entry.projectId, "project-1");
      assert.equal(entry.engagementId, "engagement-1");
      assert.equal(entry.clientId, "client-1");
      assert.equal(entry.description, "Navigation research");
      assert.equal(entry.startedAt, "2026-12-18T09:00:00.000Z");
      assert.equal(entry.endedAt, "2026-12-18T09:45:00.000Z");
      assert.equal(entry.source, "timer");
      assert.equal(entry.type, "billable");
      assert.equal(entry.state, "draft");
      assert.equal(entry.rate, 100);
      assert.equal(entry.date, localDay("2026-12-18T09:00:00.000Z"));
      assert.equal(entry.invoiceNumber, "");
      const running = store.snapshot().runningTimer;
      assert.equal(running?.engagementId, "engagement-2");
      assert.equal(running?.startedAt, "2026-12-18T09:45:00.000Z");
    } finally {
      await store.close();
    }
    // Reopening validates the persisted timer and ledger, and shows no further
    // pauses in the saved entry's private evidence.
    const reopened = await openStore(dir, { now: tick.now });
    try {
      const raw = JSON.parse(readFileSync(storePath(dir), "utf8"));
      assert.equal(raw.runningTimer.engagementId, "engagement-2");
      assert.equal(raw.timeEntries[0].pauseHistory.length, 1);
      assert.equal(raw.timeEntries[0].originalEndedAt, "2026-12-18T09:45:00.000Z");
      const visible: unknown = (reopened.snapshot().timeEntries ?? [])[0];
      assert.equal(Object.prototype.hasOwnProperty.call(visible, "pauseHistory"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(visible, "originalEndedAt"), false);
    } finally {
      await reopened.close();
    }
  });

  it("D3: stops a long session flagged for review and shortens it through correction", async () => {
    const { store, tick } = await seeded(tempDir(), clock("2026-12-18T07:00:00.000Z"));
    try {
      await store.startTimer({ engagementId: "engagement-1" });
      tick.set("2026-12-18T19:15:00.000Z");
      const stopped = await store.stopTimer();
      assert.equal(stopped.entry.id, "time-1");
      assert.equal(stopped.entry.minutes, 735);
      assert.equal(stopped.over12Hours, true);
      assert.equal(stopped.entry.endedAt, "2026-12-18T19:15:00.000Z");
      assert.equal(stopped.entry.startedAt, "2026-12-18T07:00:00.000Z");
      assert.equal(store.snapshot().runningTimer, null);
      const corrected = await store.correctTimerEntryEnd(
        "time-1",
        "2026-12-18T18:30:00.000Z",
        {},
      );
      assert.equal(corrected.entry.minutes, 690);
      assert.equal(corrected.over12Hours, false);
      assert.equal(corrected.entry.endedAt, "2026-12-18T18:30:00.000Z");
      tick.set("2026-12-18T20:00:00.000Z");
      await assert.rejects(
        store.correctTimerEntryEnd("time-1", "2026-12-18T06:59:00.000Z", {}),
        ValidationError,
      );
      const kept = (store.snapshot().timeEntries ?? [])[0];
      assert.equal(kept.endedAt, "2026-12-18T18:30:00.000Z");
      assert.equal(kept.minutes, 690);
    } finally {
      await store.close();
    }
  });

  it("recomputes a corrected end across the retained pauses and preserves the original bound", async () => {
    const { store, tick } = await seeded();
    try {
      await store.startTimer({ projectId: "project-1", note: "Research" });
      tick.set("2026-12-18T09:10:00.000Z");
      await store.pauseTimer();
      tick.set("2026-12-18T09:25:00.000Z");
      await store.resumeTimer();
      tick.set("2026-12-18T09:45:00.000Z");
      const stopped = await store.stopTimer();
      assert.equal(stopped.entry.minutes, 30);
      const shortened = await store.correctTimerEntryEnd(
        "time-1",
        "2026-12-18T09:20:00.000Z",
        { description: "Shortened research" },
      );
      assert.equal(shortened.entry.minutes, 10);
      assert.equal(shortened.entry.description, "Shortened research");
      assert.equal(shortened.entry.rate, 100);
      // The current saved end is the correction's upper bound: a correction
      // may shorten or keep it but never extend past it.
      await assert.rejects(
        store.correctTimerEntryEnd("time-1", "2026-12-18T09:45:00.000Z", {}),
        ValidationError,
      );
      await assert.rejects(
        store.correctTimerEntryEnd("time-1", "2026-12-18T09:21:00.000Z", {}),
        ValidationError,
      );
      const kept = await store.correctTimerEntryEnd("time-1", "2026-12-18T09:20:00.000Z", {});
      assert.equal(kept.entry.minutes, 10);
      assert.equal(kept.over12Hours, false);
      assert.equal((store.snapshot().timeEntries ?? [])[0].endedAt, "2026-12-18T09:20:00.000Z");
    } finally {
      await store.close();
    }
  });

  it("refuses invalid transitions, missing timers and future ends without writing", async () => {
    const { store, dir, tick } = await seeded();
    try {
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      await assert.rejects(store.pauseTimer(), ValidationError);
      await assert.rejects(store.resumeTimer(), ValidationError);
      await assert.rejects(store.stopTimer(), ValidationError);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      assert.equal(store.getRunningTimer(new Date("2026-12-18T09:00:00.000Z")), null);
      await assert.rejects(
        store.startTimer({ projectId: "project-9" }),
        MissingRecordError,
      );
      await assert.rejects(
        store.startTimer({ engagementId: "engagement-1", note: "two\nlines" }),
        ValidationError,
      );
      await assert.rejects(
        store.startTimer({ engagementId: "engagement-1", kind: "nap" as never }),
        ValidationError,
      );
      await assert.rejects(
        store.correctTimerEntryEnd("time-1", "2026-12-18T09:05:00.000Z", {}),
        MissingRecordError,
      );
      tick.set("2026-12-18T09:30:00.000Z");
      await store.startTimer({ engagementId: "engagement-1" });
      await assert.rejects(store.pauseTimer().then(() => store.pauseTimer()), ValidationError);
      await store.resumeTimer().catch(() => undefined);
      const after = store.snapshot().runningTimer;
      assert.equal(after?.pausedAt, "2026-12-18T09:30:00.000Z");
      const bytesRunning = readFileSync(storePath(dir), "utf8");
      tick.set("2026-12-18T09:20:00.000Z");
      await assert.rejects(
        store.stopTimer({ endedAt: "2026-12-18T09:35:00.000Z" }),
        ValidationError,
      );
      await assert.rejects(
        store.stopTimer({ endedAt: "2026-12-18T09:20:00.000Z" }),
        ValidationError,
      );
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesRunning);
      assert.equal((store.snapshot().timeEntries ?? []).length, 0);
    } finally {
      await store.close();
    }
  });

  it("stops a session whose parent was archived after it started", async () => {
    const { store, tick } = await seeded();
    try {
      await store.startTimer({ projectId: "project-1", note: "Archived parent" });
      tick.set("2026-12-18T09:30:00.000Z");
      await store.setArchived("project", "project-1", true);
      const stopped = await store.stopTimer();
      assert.equal(stopped.entry.minutes, 30);
      assert.equal(stopped.entry.projectId, "project-1");
      assert.equal(store.snapshot().runningTimer, null);
    } finally {
      await store.close();
    }
  });

  it("keeps the invoice lock and the manual minute edit path on a timer draft", async () => {
    const { store, tick } = await seeded();
    try {
      await store.startTimer({ projectId: "project-1", note: "Billable research" });
      tick.set("2026-12-18T09:30:00.000Z");
      const stopped = await store.stopTimer();
      const manual = await store.updateTimeEntry(stopped.entry.id, { minutes: 40 });
      assert.equal(manual.minutes, 40);
      assert.equal(manual.source, "timer");
      await store.updateTimeEntry(stopped.entry.id, { state: "confirmed" });
      await store.setTimeEntriesInvoice([stopped.entry.id], "INV-716");
      await assert.rejects(
        store.correctTimerEntryEnd(stopped.entry.id, "2026-12-18T09:20:00.000Z", {}),
        (error: unknown) =>
          error instanceof ValidationError && /cannot be edited/.test(error.message),
      );
      assert.equal((store.snapshot().timeEntries ?? [])[0].minutes, 40);
      // An ordinary create can never forge timer provenance or its timestamps.
      await assert.rejects(
        store.createTimeEntry({
          projectId: "project-1",
          date: "2026-12-18",
          minutes: 30,
          kind: "admin",
          startedAt: "2026-12-18T09:00:00.000Z",
          endedAt: "2026-12-18T09:30:00.000Z",
        } as never),
        ValidationError,
      );
    } finally {
      await store.close();
    }
  });

  it("leaves the prior timer, bytes and counters intact when a save fails, and counts replacements", async () => {
    const dir = tempDir();
    const tick = clock("2026-12-18T09:00:00.000Z");
    let failNext = false;
    const guard = guardFs(() => failNext);
    const store = await openStore(dir, { now: tick.now, fs: guard.fs });
    try {
      await store.createClient({ name: "North" });
      await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100 });
      await store.startTimer({ engagementId: "engagement-1" });
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      const renamesBefore = guard.renames();
      failNext = true;
      tick.set("2026-12-18T09:30:00.000Z");
      await assert.rejects(store.startTimer({ engagementId: "engagement-1" }), PersistenceError);
      failNext = false;
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      assert.equal(guard.renames(), renamesBefore);
      assert.deepEqual(store.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z");
      assert.equal((store.snapshot().timeEntries ?? []).length, 0);
      const replaced = await store.startTimer({ engagementId: "engagement-1" });
      assert.equal(replaced.startedAt, "2026-12-18T09:30:00.000Z");
      assert.equal(guard.renames(), renamesBefore + 1);
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      assert.equal(entries[0].id, "time-1");
      assert.equal(entries[0].minutes, 30);
      assert.equal(guard.renames(), renamesBefore + 1);
    } finally {
      await store.close();
    }
  });

  it("serializes concurrent starts into one saved draft and one remaining timer", async () => {
    const { store, tick } = await seeded();
    try {
      const [first, second] = await Promise.all([
        store.startTimer({ projectId: "project-1", note: "First" }),
        store.startTimer({ engagementId: "engagement-2", note: "Second" }),
      ]);
      assert.equal(first.note, "First");
      assert.equal(second.note, "Second");
      assert.equal(second.startedAt, first.startedAt);
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      assert.equal(entries[0].id, "time-1");
      assert.equal(entries[0].description, "First");
      assert.equal(store.snapshot().runningTimer?.note, "Second");
      assert.equal(store.snapshot().runningTimer?.engagementId, "engagement-2");
      tick.set("2026-12-18T09:15:00.000Z");
      const read = store.getRunningTimer(new Date("2026-12-18T09:15:00.000Z"));
      assert.equal(read?.elapsedMinutes, 15);
      // The detached read is a fresh object each time and reaches no stored one.
      assert.notEqual(read, store.getRunningTimer(new Date("2026-12-18T09:15:00.000Z")));
    } finally {
      await store.close();
    }
  });

  it("refuses malformed persisted timer histories and legacy timer reservations", async () => {
    const valid = {
      clientId: "client-1",
      engagementId: "engagement-1",
      startedAt: "2026-12-18T09:00:00.000Z",
      kind: "research",
      note: "",
      pausedMs: 0,
      pauses: [],
    };
    const bad = [
      { startedAt: "2026-12-18T12:00:00.000Z" },
      { ...valid, extra: true },
      { ...valid, kind: "nap" },
      { ...valid, note: " padded " },
      { ...valid, startedAt: "2026-12-18 09:00:00" },
      { ...valid, clientId: "client-9" },
      { ...valid, pausedMs: 60000 },
      { ...valid, pausedAt: "2026-12-18T09:10:00.000Z" },
      { ...valid, pauses: [["2026-12-18T09:10:00.000Z", null]] },
      {
        ...valid,
        pausedMs: 0,
        pauses: [
          ["2026-12-18T09:10:00.000Z", "2026-12-18T09:20:00.000Z"],
          ["2026-12-18T09:15:00.000Z", "2026-12-18T09:25:00.000Z"],
        ],
      },
      {
        ...valid,
        pausedMs: 600000,
        pausedAt: "2026-12-18T09:10:00.000Z",
        pauses: [["2026-12-18T09:10:00.000Z", null]],
      },
      {
        ...valid,
        pausedMs: 0,
        pauses: [["2026-12-18T08:59:00.000Z", "2026-12-18T09:10:00.000Z"]],
      },
    ];
    for (const runningTimer of bad) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(base(runningTimer)), "utf8");
      await assert.rejects(openStore(dir), PersistenceError, JSON.stringify(runningTimer));
    }
    const goodDir = tempDir();
    writeFileSync(storePath(goodDir), JSON.stringify(base(valid)), "utf8");
    const opened = await openStore(goodDir, { now: clock("2026-12-18T09:30:00.000Z").now });
    try {
      const view = opened.getRunningTimer(new Date("2026-12-18T09:30:00.000Z"));
      assert.equal(view?.elapsedMinutes, 30);
      assert.equal(view?.elapsedMs, 1800000);
      assert.equal(view?.paused, false);
      assert.equal(opened.snapshot().runningTimer?.startedAt, "2026-12-18T09:00:00.000Z");
    } finally {
      await opened.close();
    }
  });

  it("refuses a schema-7 workspace whose runningTimer key is omitted and keeps its bytes", async () => {
    const dir = tempDir();
    const path = storePath(dir);
    writeFileSync(path, JSON.stringify(base(undefined)), "utf8");
    const original = readFileSync(path);
    const opened = await openStore(dir).then(
      (store) => store,
      (error: unknown) => {
        assert.ok(error instanceof PersistenceError, `expected a PersistenceError, got ${String(error)}`);
        assert.equal((error as Error).message, "Stored schema version 7 must contain runningTimer");
        return null;
      },
    );
    if (opened !== null) {
      await opened.close();
      assert.fail("a schema-7 workspace without runningTimer must be refused");
    }
    assert.deepEqual(readFileSync(path), original);
  });

  it("opens an explicitly stored null runningTimer as an idle stopwatch", async () => {
    const dir = tempDir();
    writeFileSync(storePath(dir), JSON.stringify(base(null)), "utf8");
    const store = await openStore(dir);
    try {
      assert.equal(store.snapshot().runningTimer, null);
      assert.equal(store.getRunningTimer(new Date("2026-12-18T09:30:00.000Z")), null);
    } finally {
      await store.close();
    }
  });

  it("reports a failing clock as a persistence failure before writing", async () => {
    const dir = tempDir();
    let fail = false;
    const store = await openStore(dir, {
      now: () => {
        if (fail) throw new Error("clock unavailable");
        return new Date("2026-12-18T09:00:00.000Z");
      },
    });
    try {
      await store.createClient({ name: "North" });
      await store.createEngagement({ clientId: "client-1", name: "Retainer" });
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      fail = true;
      await assert.rejects(store.startTimer({ engagementId: "engagement-1" }), PersistenceError);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      assert.equal(store.snapshot().runningTimer, null);
    } finally {
      await store.close();
    }
  });
});
