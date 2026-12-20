/**
 * Dated task notes on the shared store write path: the optional schema-7 log
 * is validated and ordered by `parseTask`, added through one serialized commit
 * that stamps the note and its single edit event from one clock reading, and
 * kept across ordinary edits, board moves and archive changes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError, ValidationError } from "../src/model.ts";
import { openStore, PersistenceError, type Store } from "../src/store.ts";
import { parseTask } from "../src/model.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "task-notes-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** A mutable clock the test can move to any instant, forwards or backwards. */
function movableClock(initial: string): { now: () => Date; set: (at: string) => void } {
  let at = initial;
  return {
    now: () => new Date(at),
    set: (next: string) => {
      at = next;
    },
  };
}

async function hierarchy(store: Store) {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
  const project = await store.createProject({ engagementId: engagement.id, name: "P" });
  return { client, engagement, project };
}

/** A minimal pre-change schema-7 document containing `task-1` and no notes key. */
function legacySchema7(task: Record<string, unknown>): string {
  return `${JSON.stringify(
    {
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
        },
      ],
      projects: [
        {
          id: "project-1",
          engagementId: "engagement-1",
          name: "Workshop",
          objectives: "",
          status: "planned",
        },
      ],
      tasks: [task],
      items: [],
      meetings: [],
      transcripts: [],
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
      timeEntries: [],
      runningTimer: null,
      activity: [],
      nextActivityId: 1,
      nextIds: { clients: 2, engagements: 2, projects: 2, tasks: 2 },
    },
    null,
    2,
  )}\n`;
}

const LEGACY_TASK = {
  id: "task-1",
  clientId: "client-1",
  engagementId: "engagement-1",
  projectId: "project-1",
  title: "Review",
  status: "waiting",
  priority: "high",
  owner: "Sam",
  dueDate: "2026-12-22",
  context: "Renewals",
};

describe("task notes: the durable dated log", () => {
  it("D1 adds two notes, persists the newest-first log and stamps one edit event each", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    let taskId: string;
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
        context: "Renewals",
      });
      taskId = task.id;
      const before = (store.snapshot().activity ?? []).length;

      const drafted = await store.addTaskNote(taskId, "Drafted");
      assert.deepEqual(drafted, { text: "Drafted", at: "2026-12-20T10:15:00.000Z" });

      clock.set("2026-12-20T14:35:00.000Z");
      const sent = await store.addTaskNote(taskId, "Sent");
      assert.deepEqual(sent, { text: "Sent", at: "2026-12-20T14:35:00.000Z" });

      const events = (store.snapshot().activity ?? []).slice(before);
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.map((e) => [e.action, e.targetKind, e.targetId, e.at]),
        [
          ["edit", "task", taskId, "2026-12-20T10:15:00.000Z"],
          ["edit", "task", taskId, "2026-12-20T14:35:00.000Z"],
        ],
      );
    } finally {
      await store.close();
    }

    const reopened = await openStore(dir);
    try {
      const task = reopened.snapshot().tasks.find((t) => t.id === taskId)!;
      assert.deepEqual(task.notes, [
        { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
        { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
      ]);
      assert.equal(task.title, "Review");
      assert.equal(task.context, "Renewals");
      const events = reopened.snapshot().activity ?? [];
      const taskEdits = events.filter((e) => e.targetKind === "task" && e.targetId === taskId);
      assert.equal(taskEdits.length, 3, "one create and two note edits");
      assert.deepEqual(
        taskEdits.slice(-2).map((e) => e.at),
        ["2026-12-20T10:15:00.000Z", "2026-12-20T14:35:00.000Z"],
      );
    } finally {
      await reopened.close();
    }
  });

  it("D2 refuses blank text twice without changing bytes, records, counters or activity", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    let taskId: string;
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
        context: "Renewals",
      });
      taskId = task.id;
      await store.addTaskNote(taskId, "Drafted");

      const bytesBefore = readFileSync(storePath(dir), "utf8");
      const snapshotBefore = store.snapshot();
      const countersBefore = (JSON.parse(bytesBefore) as { nextIds: Record<string, number> }).nextIds;
      const nextActivityBefore = (JSON.parse(bytesBefore) as { nextActivityId: number }).nextActivityId;
      const activityBefore = snapshotBefore.activity ?? [];

      for (const text of ["", " \t\n"]) {
        await assert.rejects(store.addTaskNote(taskId, text), (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.match(error.message, /nonblank/);
          return true;
        });
        assert.deepEqual(store.snapshot().tasks, snapshotBefore.tasks);
        assert.deepEqual(store.snapshot().activity, activityBefore);
        assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      }

      const saved = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        tasks: { notes?: unknown }[];
        nextIds: Record<string, number>;
        nextActivityId: number;
      };
      assert.deepEqual(saved.tasks[0].notes, [
        { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
      ]);
      assert.deepEqual(saved.nextIds, countersBefore);
      assert.equal(saved.nextActivityId, nextActivityBefore);
    } finally {
      await store.close();
    }
  });

  it("D3 opens a pre-change schema-7 task without notes as an empty log and leaves its bytes unchanged", async () => {
    const dir = tempDir();
    const content = legacySchema7(LEGACY_TASK);
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir);
    try {
      const snapshot = store.snapshot();
      assert.deepEqual(snapshot.tasks, [LEGACY_TASK]);
      const task = snapshot.tasks[0];
      assert.deepEqual(task.notes ?? [], []);
      assert.equal("notes" in task, false);
      assert.equal(task.projectId, "project-1");
      assert.equal(task.dueDate, "2026-12-22");
      assert.equal("archived" in task, false);
      assert.equal("finishedOn" in task, false);
    } finally {
      await store.close();
    }
    assert.equal(readFileSync(storePath(dir), "utf8"), content);
  });
});

describe("task notes: queueing, ordering and validation", () => {
  it("runs two additions submitted together serially, one commit each", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:00:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
      });
      const first = store.addTaskNote(task.id, "First");
      const second = store.addTaskNote(task.id, "Second");
      const results = await Promise.all([first, second]);
      assert.deepEqual(
        results.map((note) => note.text),
        ["First", "Second"],
      );
      const saved = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        tasks: { notes?: { text: string }[] }[];
      };
      // Equal instants keep the later addition first.
      assert.deepEqual(
        saved.tasks[0].notes?.map((note) => note.text),
        ["Second", "First"],
      );
    } finally {
      await store.close();
    }
  });

  it("orders equal instants with the later addition first and repeats text verbatim", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
      });
      const multiline = "line one\n  line two\t\n<&> keep me  ";
      await store.addTaskNote(task.id, "Note");
      await store.addTaskNote(task.id, "Note");
      await store.addTaskNote(task.id, multiline);

      const stored = store.snapshot().tasks.find((t) => t.id === task.id)!;
      assert.deepEqual(stored.notes, [
        { text: multiline, at: "2026-12-20T10:15:00.000Z" },
        { text: "Note", at: "2026-12-20T10:15:00.000Z" },
        { text: "Note", at: "2026-12-20T10:15:00.000Z" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("across a clock moving backwards keeps notes ordered and returns the added note", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T14:35:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
      });
      await store.addTaskNote(task.id, "Later");
      clock.set("2026-12-20T10:15:00.000Z");
      const added = await store.addTaskNote(task.id, "Earlier");
      assert.deepEqual(added, { text: "Earlier", at: "2026-12-20T10:15:00.000Z" });
      const stored = store.snapshot().tasks.find((t) => t.id === task.id)!;
      assert.deepEqual(stored.notes, [
        { text: "Later", at: "2026-12-20T14:35:00.000Z" },
        { text: "Earlier", at: "2026-12-20T10:15:00.000Z" },
      ]);
    } finally {
      await store.close();
    }
  });

  it("returns detached notes and freezes snapshots recursively", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
      });
      const note = await store.addTaskNote(task.id, "Drafted");
      note.text = "Changed by the caller";
      const snapshot = store.snapshot();
      const stored = snapshot.tasks.find((t) => t.id === task.id)!;
      assert.equal(stored.notes?.[0].text, "Drafted");
      assert.ok(Object.isFrozen(stored));
      assert.ok(Object.isFrozen(stored.notes));
      assert.ok(Object.isFrozen(stored.notes?.[0]));
      assert.throws(() => {
        (stored.notes as unknown as { text: string }[])[0].text = "Mutated";
      }, TypeError);
      assert.equal(store.snapshot().tasks.find((t) => t.id === task.id)?.notes?.[0].text, "Drafted");
    } finally {
      await store.close();
    }
  });

  it("refuses an unknown task id with MissingRecordError and leaves the workspace intact", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: () => new Date("2026-12-20T10:15:00.000Z") });
    try {
      await hierarchy(store);
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      await assert.rejects(store.addTaskNote("task-77", "Nope"), MissingRecordError);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
    } finally {
      await store.close();
    }
  });

  it("publishes nothing when the addition cannot be persisted", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const setup = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(setup);
      await setup.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Review" });
    } finally {
      await setup.close();
    }
    const saved = readFileSync(storePath(dir), "utf8");
    const failing = {
      renameSync: () => {
        const error: NodeJS.ErrnoException = new Error("simulated EIO");
        error.code = "EIO";
        throw error;
      },
    };
    const store = await openStore(dir, { fs: failing, now: clock.now });
    try {
      await assert.rejects(store.addTaskNote("task-1", "Drafted"), PersistenceError);
      assert.equal("notes" in (store.snapshot().tasks[0] ?? {}), false);
    } finally {
      await store.close();
    }
    assert.equal(readFileSync(storePath(dir), "utf8"), saved);
  });

  it("preserves the log across updateTask, moveTask and archive/restore", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    let taskId: string;
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Review",
        status: "done",
      });
      taskId = task.id;
      const finishedOn = task.finishedOn;
      assert.ok(finishedOn);
      await store.addTaskNote(taskId, "Drafted");
      const note = { text: "Drafted", at: "2026-12-20T10:15:00.000Z" };

      const edited = await store.updateTask(taskId, { title: "Renamed", owner: "Sam" });
      assert.deepEqual(edited.notes, [note]);
      assert.equal(edited.projectId, h.project.id);
      assert.equal(edited.finishedOn, finishedOn);

      const moved = await store.moveTask(taskId, "waiting", { kind: "all" });
      assert.deepEqual(moved.notes, [note]);
      assert.equal("finishedOn" in moved, false);

      await store.setArchived("task", taskId, true);
      const archivedNote = await store.addTaskNote(taskId, "Archived note");
      assert.equal(archivedNote.text, "Archived note");
      await store.setArchived("task", taskId, false);
      const restored = store.snapshot().tasks.find((t) => t.id === taskId)!;
      assert.deepEqual(
        restored.notes?.map((n) => n.text),
        ["Archived note", "Drafted"],
      );
      assert.equal(restored.projectId, h.project.id);
    } finally {
      await store.close();
    }
  });

  it("ignores caller-supplied notes on create and edit allowlists", async () => {
    const dir = tempDir();
    const clock = movableClock("2026-12-20T10:15:00.000Z");
    const store = await openStore(dir, { now: clock.now });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Review",
        notes: [{ text: "Forged", at: "2026-12-20T10:15:00.000Z" }],
      } as never);
      assert.equal("notes" in task, false);
      const edited = await store.updateTask(task.id, {
        notes: [{ text: "Forged", at: "2026-12-20T10:15:00.000Z" }],
      } as never);
      assert.equal("notes" in edited, false);
      const stored = store.snapshot().tasks.find((t) => t.id === task.id)!;
      assert.equal("notes" in stored, false);
    } finally {
      await store.close();
    }
  });

  it("refuses a malformed stored log as a whole", async () => {
    const bad = [
      [{ text: "ok", at: "2026-12-20T10:15:00Z" }],
      [{ text: "ok", at: "2026-02-30T12:00:00.000Z" }],
      [{ text: "  ", at: "2026-12-20T10:15:00.000Z" }],
      [{ text: "ok" }],
      [{ text: "ok", at: "2026-12-20T10:15:00.000Z", extra: 1 }],
      "memo",
      {},
      null,
    ];
    for (const notes of bad) {
      const dir = tempDir();
      const content = legacySchema7({ ...LEGACY_TASK, notes });
      writeFileSync(storePath(dir), content, "utf8");
      await assert.rejects(openStore(dir), PersistenceError, JSON.stringify(notes));
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
    }
  });

  it("keeps the new field exclusive to schema 7 and leaves meeting notes a string", async () => {
    // A valid schema-6 document opens without task notes.
    const okDir = tempDir();
    const schema6 = JSON.parse(legacySchema7(LEGACY_TASK)) as Record<string, unknown>;
    schema6.schemaVersion = 6;
    for (const key of ["settings", "timeEntries", "runningTimer"]) delete schema6[key];
    delete (schema6 as { nextIds: Record<string, number> }).nextIds.timeEntries;
    writeFileSync(storePath(okDir), JSON.stringify(schema6), "utf8");
    const opened = await openStore(okDir);
    try {
      assert.equal("notes" in (opened.snapshot().tasks[0] ?? {}), false);
    } finally {
      await opened.close();
    }

    // The same document with a present notes key — an empty array included —
    // is refused rather than read as an unrecorded log.
    for (const notes of [[], [{ text: "ok", at: "2026-12-20T10:15:00.000Z" }]]) {
      const badDir = tempDir();
      const document = JSON.parse(legacySchema7(LEGACY_TASK)) as Record<string, unknown>;
      document.schemaVersion = 6;
      for (const key of ["settings", "timeEntries", "runningTimer"]) delete document[key];
      (document.tasks as Record<string, unknown>[])[0].notes = notes;
      const content = JSON.stringify(document);
      writeFileSync(storePath(badDir), content, "utf8");
      await assert.rejects(openStore(badDir), PersistenceError);
      assert.equal(readFileSync(storePath(badDir), "utf8"), content);
    }

    // Meetings keep their own single notes string.
    const dir = tempDir();
    const store = await openStore(dir);
    try {
      const h = await hierarchy(store);
      const meeting = await store.createMeeting({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Kickoff",
        date: "2026-12-20",
        notes: "A string",
      });
      assert.equal(meeting.notes, "A string");
    } finally {
      await store.close();
    }
  });

  it("parses a legacy task without inventing a log and keeps omitted notes omitted on save", () => {
    const parsed = parseTask(LEGACY_TASK);
    assert.equal("notes" in parsed, false);
    const withNotes = parseTask({
      ...LEGACY_TASK,
      notes: [
        { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
        { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
      ],
    });
    assert.deepEqual(withNotes.notes, [
      { text: "Sent", at: "2026-12-20T14:35:00.000Z" },
      { text: "Drafted", at: "2026-12-20T10:15:00.000Z" },
    ]);
  });
});
