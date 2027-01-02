/**
 * Edit detail recorded at the shared store boundary: ordinary page, board and
 * operation edits carry the changed field identifiers (and a workflow
 * destination) in their one journal event, while task notes and transcript
 * attachments annotate the events they already earned. Legacy events keep their
 * five keys and the serialized journal never carries record text or values.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fsyncSync as fsyncSyncImpl } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import { openStore, PersistenceError, type Store } from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "activity-edits-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

const fixedAt = "2027-01-02T09:00:00.000Z";

function clock(): () => Date {
  return () => new Date(fixedAt);
}

/** A schema-7 document with one client, two engagements and one open task. */
function seeded(overrides: Record<string, unknown> = {}) {
  const client = (overrides.client as Record<string, unknown>) ?? {};
  const { client: _client, ...rest } = overrides;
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
        ...client,
      },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Eng", objectives: "", status: "planned" },
      { id: "engagement-2", clientId: "client-1", name: "Other", objectives: "", status: "planned" },
    ],
    projects: [
      { id: "project-1", engagementId: "engagement-1", name: "P", objectives: "", status: "planned" },
    ],
    tasks: [
      {
        id: "task-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Task",
        status: "open",
        priority: "normal",
        owner: "",
        context: "",
      },
    ],
    items: [],
    meetings: [],
    transcripts: [],
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [],
    runningTimer: null,
    activity: [],
    nextActivityId: 1,
    nextIds: { clients: 2, engagements: 3, projects: 2, tasks: 2, items: 1, meetings: 1 },
    ...rest,
  };
}

/** Write a seeded document and open it with the fixed clock. */
async function openSeeded(dir: string, document: unknown, options: Record<string, unknown> = {}) {
  writeFileSync(storePath(dir), JSON.stringify(document), "utf8");
  return openStore(dir, { now: clock(), ...options });
}

function savedDocument(dir: string) {
  return JSON.parse(readFileSync(storePath(dir), "utf8"));
}

describe("edit detail at the shared store boundary", () => {
  it("D1: records board movements with status detail and one destination", async () => {
    const dir = tempDir();
    const store = await openSeeded(dir, seeded({ nextActivityId: 10 }));
    try {
      await store.moveTask("task-1", "waiting", { kind: "engagement", id: "engagement-1" });
      await assert.rejects(
        store.moveTask("task-1", "in_progress", { kind: "engagement", id: "engagement-2" }),
        ValidationError,
      );
      // A repeated save of the value already stored is a no-op: no event.
      await store.moveTask("task-1", "waiting", { kind: "engagement", id: "engagement-1" });
      await store.moveTask("task-1", "done", { kind: "engagement", id: "engagement-1" });
      assert.equal(store.snapshot().activity!.length, 2);
    } finally {
      await store.close();
    }
    const saved = savedDocument(dir);
    assert.deepEqual(saved.activity, [
      {
        id: 10,
        at: fixedAt,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: { fields: ["status"], to: "waiting" },
      },
      {
        id: 11,
        at: fixedAt,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: { fields: ["status"], to: "done" },
      },
    ]);
    assert.equal(saved.nextActivityId, 12);
    const reopened = await openStore(dir);
    try {
      assert.equal(reopened.snapshot().tasks[0].status, "done");
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
    } finally {
      await reopened.close();
    }
  });

  it("D2: records only the fields an ordinary edit changed, in family order", async () => {
    const dir = tempDir();
    const store = await openSeeded(
      dir,
      seeded({
        tasks: [
          {
            id: "task-1",
            clientId: "client-1",
            engagementId: "engagement-1",
            projectId: "project-1",
            title: "Draft",
            status: "open",
            priority: "normal",
            owner: "Jo",
            dueDate: "2027-01-10",
            context: "",
          },
        ],
        nextActivityId: 4,
      }),
    );
    try {
      await store.updateTask("task-1", { owner: "Jo", dueDate: "2027-01-12" });
      await store.updateTask("task-1", {
        priority: "high",
        title: "Send draft",
        clearProject: true,
      });
    } finally {
      await store.close();
    }
    const saved = savedDocument(dir);
    assert.deepEqual(saved.activity, [
      {
        id: 4,
        at: fixedAt,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: { fields: ["dueDate"] },
      },
      {
        id: 5,
        at: fixedAt,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: { fields: ["title", "priority", "projectId"] },
      },
    ]);
    assert.equal(saved.nextActivityId, 6);
    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
      assert.equal("projectId" in reopened.snapshot().tasks[0], false);
    } finally {
      await reopened.close();
    }
  });

  it("D3: annotates task notes and transcript attachments without their text", async () => {
    const dir = tempDir();
    const store = await openSeeded(
      dir,
      seeded({
        nextIds: { clients: 2, engagements: 3, projects: 2, tasks: 2, items: 1, meetings: 2 },
        meetings: [
          {
            id: "meeting-1",
            clientId: "client-1",
            engagementId: "engagement-1",
            title: "M",
            date: "2026-01-01",
            notes: "",
          },
        ],
        nextActivityId: 5,
      }),
    );
    let before = 0;
    try {
      before = store.snapshot().activity!.length;
      const note = await store.addTaskNote("task-1", "Orchid reminder");
      assert.equal(note.at, fixedAt);
      const service = transcriptService(store);
      await service.importTranscript(
        { kind: "paste" as const, text: "Orchid review" },
        { meetingId: "meeting-1" },
      );
      await service.importTranscript(
        { kind: "paste" as const, text: "Orchid  review" },
        { meetingId: "meeting-1" },
      );
      // The exact repeat of the second attachment changes nothing.
      const events = store.snapshot().activity!.length;
      await service.importTranscript(
        { kind: "paste" as const, text: "Orchid  review" },
        { meetingId: "meeting-1" },
      );
      assert.equal(store.snapshot().activity!.length, events);
      assert.equal(store.snapshot().activity!.length, before + 3);
    } finally {
      await store.close();
    }
    const saved = savedDocument(dir);
    assert.deepEqual(saved.activity.slice(before), [
      {
        id: 5,
        at: fixedAt,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: { fields: ["notes"] },
      },
      {
        id: 6,
        at: fixedAt,
        action: "edit",
        targetKind: "meeting",
        targetId: "meeting-1",
        detail: { fields: ["transcript"] },
      },
      {
        id: 7,
        at: fixedAt,
        action: "edit",
        targetKind: "meeting",
        targetId: "meeting-1",
        detail: { fields: ["transcript"] },
      },
    ]);
    assert.equal(JSON.stringify(saved.activity).split("Orchid").length, 1);
    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
    } finally {
      await reopened.close();
    }
  });

  it("D4: a failed save rolls back, and the retry records its one detailed event", async () => {
    const dir = tempDir();
    const journal = Array.from({ length: 7 }, (_, index) => ({
      id: index + 1,
      at: fixedAt,
      action: "create",
      targetKind: "client",
      targetId: "client-1",
    }));
    let flushes = 0;
    const store = await openSeeded(
      dir,
      seeded({ client: { hourlyRate: 85 }, activity: journal, nextActivityId: 8 }),
      {
        platform: "linux",
        fs: {
          fsyncSync: (fd: number) => {
            flushes += 1;
            if (flushes === 2) throw new Error("simulated directory flush failure");
            fsyncSyncImpl(fd);
          },
        },
      },
    );
    try {
      await assert.rejects(
        store.updateClient("client-1", { hourlyRate: 137.25 }),
        PersistenceError,
      );
      assert.equal(store.snapshot().clients[0].hourlyRate, 85);
      assert.deepEqual(store.snapshot().activity, journal);
    } finally {
      await store.close();
    }
    const rolledBack = savedDocument(dir);
    assert.equal(rolledBack.clients[0].hourlyRate, 85);
    assert.deepEqual(rolledBack.activity, journal);
    assert.equal(rolledBack.nextActivityId, 8);

    const reopened = await openStore(dir, { now: clock() });
    try {
      assert.equal(reopened.snapshot().clients[0].hourlyRate, 85);
      assert.deepEqual(reopened.snapshot().activity, journal);
      await reopened.updateClient("client-1", { hourlyRate: 137.25 });
    } finally {
      await reopened.close();
    }
    const saved = savedDocument(dir);
    assert.equal(saved.clients[0].hourlyRate, 137.25);
    assert.equal(saved.nextActivityId, 9);
    assert.deepEqual(saved.activity, [
      ...journal,
      {
        id: 8,
        at: fixedAt,
        action: "edit",
        targetKind: "client",
        targetId: "client-1",
        detail: { fields: ["hourlyRate"] },
      },
    ]);
    const again = await openStore(dir);
    try {
      assert.equal(again.snapshot().clients[0].hourlyRate, 137.25);
      assert.deepEqual(again.snapshot().activity, saved.activity);
    } finally {
      await again.close();
    }
  });

  it("mixes workflow and ordinary edits, finished states and blank date clearing", async () => {
    const dir = tempDir();
    const store = await openSeeded(dir, seeded({ nextActivityId: 1 }));
    try {
      await store.updateTask("task-1", { status: "in_progress", title: "Started" });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["status", "title"],
        to: "in_progress",
      });
      await store.updateTask("task-1", { status: "done", dueDate: "2027-03-04" });
      const done = store.snapshot().tasks[0];
      assert.equal(done.status, "done");
      assert.equal(typeof done.finishedOn, "string");
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["status", "dueDate"],
        to: "done",
      });
      // Leaving the finished state records its movement and drops finishedOn.
      await store.updateTask("task-1", { status: "open", dueDate: "" });
      assert.equal("dueDate" in store.snapshot().tasks[0], false);
      assert.equal("finishedOn" in store.snapshot().tasks[0], false);
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["status", "dueDate"],
        to: "open",
      });
      const counter = store.snapshot().activity!.length;
      // A save of the values already stored is a no-op: no event, no advance.
      await store.updateTask("task-1", { status: "open", title: "Started" });
      assert.equal(store.snapshot().activity!.length, counter);
      // Invalid input leaves the journal and counter unchanged.
      await assert.rejects(store.updateTask("task-1", { dueDate: "not-a-date" }), ValidationError);
      assert.equal(store.snapshot().activity!.length, counter);
      const detail = store.snapshot().activity!.at(-1)!.detail!;
      assert.ok(Object.isFrozen(detail));
      assert.ok(Object.isFrozen(detail.fields));
    } finally {
      await store.close();
    }
  });

  it("records zero and cleared rates, rounding, status, state, context and notes", async () => {
    const dir = tempDir();
    const store = await openSeeded(dir, seeded({ nextActivityId: 1 }));
    try {
      await store.updateClient("client-1", { hourlyRate: 0 });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["hourlyRate"],
      });
      await store.updateClient("client-1", { hourlyRate: null });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["hourlyRate"],
      });
      await store.updateEngagement("engagement-1", {
        roundingRule: "half_hour",
        objectives: "Grow",
      });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["objectives", "roundingRule"],
      });
      await store.updateProject("project-1", { status: "active" });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["status"],
        to: "active",
      });
      const item = await store.createItem({
        clientId: "client-1",
        engagementId: "engagement-1",
        kind: "blocker",
        title: "Item",
      });
      await store.updateItem(item.id, { state: "closed", context: "Blocked" });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["state", "context"],
        to: "closed",
      });
      const meeting = await store.createMeeting({
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "M",
        date: "2026-01-01",
      });
      await store.updateMeeting(meeting.id, { notes: "Minutes" });
      assert.deepEqual(store.snapshot().activity!.at(-1)!.detail, {
        fields: ["notes"],
      });
      // A task with existing notes saved unchanged records nothing.
      await store.addTaskNote("task-1", "First");
      const counter = store.snapshot().activity!.length;
      await store.updateTask("task-1", { title: "Task" });
      assert.equal(store.snapshot().activity!.length, counter);
    } finally {
      await store.close();
    }
  });

  it("queued updates compare against the value the preceding commit left", async () => {
    const dir = tempDir();
    const store = await openSeeded(dir, seeded({ nextActivityId: 1 }));
    try {
      const first = store.updateTask("task-1", { title: "Queued" });
      const second = store.updateTask("task-1", { title: "Queued", priority: "high" });
      await Promise.all([first, second]);
      const events = store.snapshot().activity!;
      assert.equal(events.length, 2);
      assert.deepEqual(events[0].detail, { fields: ["title"] });
      assert.deepEqual(events[1].detail, { fields: ["priority"] });
    } finally {
      await store.close();
    }
  });
});
