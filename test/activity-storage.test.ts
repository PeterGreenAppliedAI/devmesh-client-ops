import assert from "node:assert/strict";
import {
  existsSync,
  fsyncSync as fsyncSyncImpl,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_RETENTION_LIMIT,
  ACTIVITY_TARGET_KINDS,
  allocateActivityId,
  parseActivityEvent,
  selectRecentActivity,
  type ActivityEvent,
} from "../src/activity.ts";
import {
  openStore,
  PersistenceError,
  ValidationError,
  type Snapshot,
  type Store,
} from "../src/store.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { acquireWorkspaceLock } from "../src/workspace-lock.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "activity-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** Prove the folder socket name is free by acquiring and releasing it. */
async function assertOwnershipReleased(dir: string): Promise<void> {
  const lock = await acquireWorkspaceLock(dir);
  await lock.close();
}

/** A stored document with one record of every target family. */
function documentWithEveryFamily(overrides: Record<string, unknown> = {}) {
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
      { id: "engagement-1", clientId: "client-1", name: "E", objectives: "", status: "planned" },
    ],
    projects: [
      { id: "project-1", engagementId: "engagement-1", name: "P", objectives: "", status: "planned" },
    ],
    tasks: [
      {
        id: "task-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "T",
        status: "open",
        priority: "normal",
        owner: "",
        context: "",
      },
    ],
    items: [
      {
        id: "item-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        kind: "blocker",
        title: "I",
        context: "",
        state: "open",
      },
    ],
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
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    nextIds: { clients: 2, engagements: 2, projects: 2, tasks: 2, items: 2, meetings: 2 },
    ...overrides,
  };
}

/**
 * The same document at schema 5, which predates the transcripts: it keeps the
 * journal fields but carries no transcript list. Tests use it to check that
 * the schema-5 rules still hold alongside the schema-6 rules.
 */
function documentAtSchemaFive(): Record<string, unknown> {
  const document = documentWithEveryFamily({ schemaVersion: 5 }) as Record<string, unknown>;
  delete document.transcripts;
  return document;
}

/** A valid base event; overrides are untyped so malformed values can be built. */
function event(overrides: Record<string, unknown> = {}): ActivityEvent {
  return {
    id: 1,
    at: "2026-02-03T04:05:06.007Z",
    action: "create",
    targetKind: "client",
    targetId: "client-1",
    ...overrides,
  } as ActivityEvent;
}

/** A journal of `count` valid client events with ascending ids from `start`. */
function journalOf(count: number, start = 1): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (let id = start; id < start + count; id += 1) events.push(event({ id }));
  return events;
}

/** The instant the fixed clock used by these tests returns. */
const fixedAt = "2026-02-03T04:05:06.007Z";

/** A fixed clock that returns the given instant (default `fixedAt`) every call. */
function clock(at: string = fixedAt): () => Date {
  return () => new Date(at);
}

/** Write a document, expect opening to fail, and check file and lock are kept. */
async function assertRefused(dir: string, value: unknown, pattern?: RegExp): Promise<void> {
  const content = JSON.stringify(value);
  writeFileSync(storePath(dir), content, "utf8");
  await assert.rejects(openStore(dir), (error: unknown) => {
    assert.ok(error instanceof PersistenceError, `expected PersistenceError, got ${String(error)}`);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
  assert.equal(readFileSync(storePath(dir), "utf8"), content, "stored file left untouched");
  await assertOwnershipReleased(dir);
}

/** Create a client in an otherwise empty workspace, for valid targets. */
async function hierarchy(store: Store) {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
  const project = await store.createProject({ engagementId: engagement.id, name: "P" });
  return { client, engagement, project };
}

describe("activity journal storage", () => {
  it("starts new workspaces with an empty journal and records each create", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: clock() });
    try {
      const snapshot = store.snapshot();
      assert.deepEqual(snapshot.activity, []);

      // Opening an empty directory writes nothing on its own: the journal is
      // empty until the first successful create, which writes schema 6 and
      // records its own event with that create.
      assert.equal(existsSync(storePath(dir)), false);
      await hierarchy(store);
      assert.deepEqual(store.snapshot().activity, [
        event({ id: 1, action: "create", targetKind: "client", targetId: "client-1" }),
        event({ id: 2, action: "create", targetKind: "engagement", targetId: "engagement-1" }),
        event({ id: 3, action: "create", targetKind: "project", targetId: "project-1" }),
      ]);
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.schemaVersion, 7);
    assert.deepEqual(saved.activity, [
      event({ id: 1, action: "create", targetKind: "client", targetId: "client-1" }),
      event({ id: 2, action: "create", targetKind: "engagement", targetId: "engagement-1" }),
      event({ id: 3, action: "create", targetKind: "project", targetId: "project-1" }),
    ]);
    assert.equal(saved.nextActivityId, 4);

    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
      assert.deepEqual(reopened.snapshot().clients, saved.clients);
    } finally {
      await reopened.close();
    }
  });

  it("reads and rewrites a stored journal faithfully", async () => {
    const dir = tempDir();
    const journal = [
      event({ id: 1 }),
      event({ id: 3, action: "edit", targetKind: "task", targetId: "task-1" }),
      event({ id: 4, action: "archive", targetKind: "project", targetId: "project-1" }),
      event({ id: 5, action: "restore", targetKind: "item", targetId: "item-1" }),
      event({ id: 6, action: "edit", targetKind: "meeting", targetId: "meeting-1" }),
      event({ id: 7, action: "edit", targetKind: "engagement", targetId: "engagement-1" }),
    ];
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: journal, nextActivityId: 8 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock(fixedAt) });
    try {
      const snapshot = store.snapshot();
      assert.deepEqual(snapshot.activity, journal);
      // The snapshot journal is detached and frozen, so callers cannot mutate
      // the committed journal.
      assert.ok(Object.isFrozen(snapshot.activity));
      assert.ok(Object.isFrozen(snapshot.activity![0]));
      assert.notEqual(snapshot.activity, store.snapshot().activity);
      // An effective edit keeps the stored journal and appends its own event
      // after the ids already used, at the current schema.
      await store.updateClient("client-1", { name: "Renamed" });
      const edited = store.snapshot().activity!;
      assert.deepEqual(edited.slice(0, journal.length), journal);
      assert.deepEqual(
        edited.at(-1),
        event({
          id: 8,
          action: "edit",
          targetId: "client-1",
          detail: { fields: ["name"] },
        }),
      );
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.schemaVersion, 7);
    assert.deepEqual(saved.activity.slice(0, journal.length), journal);
    assert.equal(saved.activity.length, journal.length + 1);
    assert.equal(saved.nextActivityId, 9);

    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
      assert.equal(reopened.snapshot().clients[0].name, "Renamed");
    } finally {
      await reopened.close();
    }
  });

  it("D1: opens and keeps a schema 7 workspace whose edit events mix legacy and detailed shapes", async () => {
    const dir = tempDir();
    const at = "2027-01-02T09:00:00.000Z";
    const legacy = event({ id: 1, at, action: "edit", targetKind: "task", targetId: "task-1" });
    const detailed = event({
      id: 2,
      at,
      action: "edit",
      targetKind: "task",
      targetId: "task-1",
      detail: { fields: ["status"], to: "waiting" },
    });
    const journal = [legacy, detailed];
    const content = JSON.stringify(
      documentWithEveryFamily({
        schemaVersion: 7,
        settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
        timeEntries: [],
        runningTimer: null,
        activity: journal,
        nextActivityId: 3,
      }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, { now: clock(fixedAt) });
    try {
      assert.deepEqual(store.snapshot().activity, journal);
      // Opening never rewrites the stored bytes.
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
      // The no-op archive save persists the journal without allocating an event.
      await store.setArchived("client", "client-1", false);
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.schemaVersion, 7);
    assert.deepEqual(saved.activity, journal);
    assert.equal(saved.nextActivityId, 3);
    // The legacy event keeps exactly its five keys: no detail key is invented.
    assert.equal("detail" in saved.activity[0], false);
    assert.deepEqual(saved.activity[1].detail, { fields: ["status"], to: "waiting" });

    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, journal);
      assert.equal("detail" in reopened.snapshot().activity![0], false);
    } finally {
      await reopened.close();
    }
  });

  it("D2: reads stored edit details into the frozen snapshot and recent-activity selection", async () => {
    const dir = tempDir();
    const at = "2027-01-02T09:00:00.000Z";
    const taskDetail = {
      fields: ["status", "title", "priority"],
      to: "in_progress",
    };
    const itemDetail = { fields: ["state"], to: "closed" };
    const journal = [
      event({
        id: 1,
        at,
        action: "edit",
        targetKind: "task",
        targetId: "task-1",
        detail: taskDetail,
      }),
      event({
        id: 2,
        at,
        action: "edit",
        targetKind: "item",
        targetId: "item-1",
        detail: itemDetail,
      }),
    ];
    writeFileSync(
      storePath(dir),
      JSON.stringify(
        documentWithEveryFamily({
          schemaVersion: 7,
          settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
          timeEntries: [],
          runningTimer: null,
          activity: journal,
          nextActivityId: 3,
        }),
      ),
      "utf8",
    );
    const store = await openStore(dir, { now: clock(fixedAt) });
    try {
      const snapshot = store.snapshot();
      assert.deepEqual(snapshot.activity, journal);
      // Equal timestamps order the selection by descending id.
      const selection = selectRecentActivity(snapshot);
      assert.deepEqual(
        selection.map((entry) => entry.id),
        [2, 1],
      );
      assert.deepEqual(selection[0].detail, itemDetail);
      assert.deepEqual(selection[1].detail, taskDetail);
      for (const result of [snapshot.activity!, selection]) {
        for (const entry of result) {
          assert.ok(Object.isFrozen(entry.detail));
          assert.ok(Object.isFrozen(entry.detail!.fields));
        }
      }
      // Each result detaches its nested detail from the other.
      assert.notEqual(selection[0].detail, snapshot.activity![1].detail);
      assert.notEqual(selection[0].detail!.fields, snapshot.activity![1].detail!.fields);
    } finally {
      await store.close();
    }
  });

  it("accepts schemas 1, 3 and 4 with an empty in-memory journal and no open-time rewrite", async () => {
    const documents: unknown[] = [
      {
        schemaVersion: 1,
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
        engagements: [],
        projects: [],
        nextIds: { clients: 2 },
      },
      {
        schemaVersion: 3,
        clients: [],
        engagements: [],
        projects: [],
        tasks: [],
        items: [],
        meetings: [],
        nextIds: {},
      },
      {
        schemaVersion: 4,
        clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "", archived: true }],
        engagements: [],
        projects: [],
        tasks: [],
        items: [],
        meetings: [],
        nextIds: { clients: 2 },
      },
    ];
    for (const document of documents) {
      const dir = tempDir();
      const content = JSON.stringify(document);
      writeFileSync(storePath(dir), content, "utf8");
      const store = await openStore(dir, { now: clock() });
      try {
        const snapshot = store.snapshot();
        assert.deepEqual(snapshot.activity, [], `schema ${(document as { schemaVersion: number }).schemaVersion} journal`);
        await assert.rejects(acquireWorkspaceLock(dir), (error: unknown) => {
          assert.equal((error as Error).name, "BusyStoreError");
          return true;
        });
        // Opening never rewrites the file, so no history is invented on read.
        assert.equal(readFileSync(storePath(dir), "utf8"), content);
      } finally {
        await store.close();
      }
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
      // An ordinary successful save upgrades to schema 6. No event is invented
      // for records that already existed: the journal starts with the save's own
      // event, if that save changed a record effectively.
      if ((document as { schemaVersion: number }).schemaVersion === 4) {
        const saving = await openStore(dir, { now: clock() });
        try {
          // Restoring the already-archived client changes the record, so the
          // save's event is recorded; the records that predate the journal get
          // none invented for them.
          await saving.setArchived("client", "client-1", false);
        } finally {
          await saving.close();
        }
        const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
        assert.equal(saved.schemaVersion, 7);
        assert.deepEqual(saved.activity, [
          event({ id: 1, action: "restore", targetKind: "client", targetId: "client-1" }),
        ]);
        assert.equal(saved.nextActivityId, 2);
      }
      if ((document as { schemaVersion: number }).schemaVersion === 1) {
        const saving = await openStore(dir, { now: clock(fixedAt) });
        try {
          await saving.updateClient("client-1", { name: "Renamed" });
        } finally {
          await saving.close();
        }
        const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
        assert.equal(saved.schemaVersion, 7);
        assert.deepEqual(saved.activity, [
          event({
            id: 1,
            action: "edit",
            targetKind: "client",
            targetId: "client-1",
            detail: { fields: ["name"] },
          }),
        ]);
        assert.equal(saved.nextActivityId, 2);
      }
    }
  });

  it("refuses a failed save's upgrade without rewriting the file", async () => {
    // A save that fails must leave the legacy file exactly as it was, so the
    // upgrade only happens on an ordinary successful save.
    const dir = tempDir();
    const content = JSON.stringify({
      schemaVersion: 1,
      clients: [
        { id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      ],
      engagements: [],
      projects: [],
      nextIds: { clients: 2 },
    });
    writeFileSync(storePath(dir), content, "utf8");
    // Inject a write failure only for the store's temporary save file, so lock
    // acquisition still succeeds but the save cannot complete.
    // The injected failure starts only after the store is open.
    let failing = false;
    const store = await openStore(dir, {
      fs: {
        writeSync: (fd: number, data: Uint8Array) => {
          if (failing) throw new Error("simulated write failure");
          return writeSync(fd, data);
        },
      },
    });
    failing = true;
    try {
      await assert.rejects(store.updateClient("client-1", { name: "Renamed" }), PersistenceError);
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
      assert.deepEqual(store.snapshot().activity, []);
    } finally {
      await store.close();
    }
  });

  it("refuses a version 4 document that already carries journal fields", async () => {
    const dir = tempDir();
    const base = documentWithEveryFamily({ schemaVersion: 4 });
    delete (base as Record<string, unknown>).activity;
    delete (base as Record<string, unknown>).nextActivityId;
    delete (base as Record<string, unknown>).transcripts;
    for (const extra of [{ activity: [] }, { nextActivityId: 1 }, { activity: [], nextActivityId: 1 }]) {
      await assertRefused(dir, { ...base, ...extra }, /unsupported field/);
    }
  });

  it("refuses a schema 5 document that lacks or misplaces the journal fields", async () => {
    const dir = tempDir();
    // A version 5 document: the journal fields are required and the transcripts
    // do not exist yet, so the base carries the journal and no transcript list.
    const base = documentAtSchemaFive();
    const withoutActivity = { ...base };
    delete (withoutActivity as Record<string, unknown>).activity;
    await assertRefused(dir, withoutActivity, /invalid/);
    const withoutCounter = { ...base };
    delete (withoutCounter as Record<string, unknown>).nextActivityId;
    await assertRefused(dir, withoutCounter, /invalid/);
    await assertRefused(dir, { ...base, activity: {} });
    await assertRefused(dir, { ...base, activity: "none" });
    await assertRefused(dir, { ...base, nextIds: { clients: 2 } });
    await assertRefused(dir, { ...base, extra: true }, /unsupported field/);
  });

  it("refuses malformed events under the strict event rules", async () => {
    // Each case names the rule it isolates, so a case that is refused for some
    // other reason cannot hide a missing check. Every journal here carries a
    // counter of 2, which is valid for the single event id 1 these cases use,
    // so the only possible refusal is that event's own rule.
    const dir = tempDir();
    const single: unknown[][] = [
      // Exact keys: an unknown field is refused.
      [{ ...event(), extra: true }],
      // Every missing field is refused, one case per field.
      [{ at: "2026-02-03T04:05:06.007Z", action: "create", targetKind: "client", targetId: "client-1" }],
      [{ id: 1, action: "create", targetKind: "client", targetId: "client-1" }],
      [{ id: 1, at: "2026-02-03T04:05:06.007Z", targetKind: "client", targetId: "client-1" }],
      [{ id: 1, at: "2026-02-03T04:05:06.007Z", action: "create", targetId: "client-1" }],
      [{ id: 1, at: "2026-02-03T04:05:06.007Z", action: "create", targetKind: "client" }],
      // An event must be an object.
      ["not an event"],
      [null],
      [[event()]],
      // Invalid IDs: non-positive, non-integer, unsafe, at the ceiling, string.
      [event({ id: 0 })],
      [event({ id: -1 })],
      [event({ id: 1.5 })],
      [event({ id: Number.MAX_SAFE_INTEGER })],
      [event({ id: Number.MAX_SAFE_INTEGER + 2 })],
      [event({ id: "1" })],
      [event({ id: null })],
      // Invalid timestamps: not canonical UTC, impossible, or offset.
      [event({ at: "2026-02-03T04:05:06Z" })],
      [event({ at: "2026-02-03T04:05:06.07Z" })],
      [event({ at: "2026-02-03T04:05:06.007+00:00" })],
      [event({ at: "2026-02-03T04:05:06.007" })],
      [event({ at: "2026-02-03 04:05:06.007Z" })],
      [event({ at: "2026-02-03T04:05:06.007Z\n" })],
      [event({ at: "2026-02-03T04:05:06.007Z\r\n" })],
      [event({ at: "2023-02-29T00:00:00.000Z" })],
      [event({ at: "2026-13-01T00:00:00.000Z" })],
      [event({ at: "2026-02-03T24:00:00.000Z" })],
      [event({ at: "" })],
      [event({ at: 1700000000000 })],
      // Invalid actions and target kinds.
      [event({ action: "delete" })],
      [event({ action: "CREATE" })],
      [event({ action: null })],
      [event({ targetKind: "workspace" })],
      [event({ targetKind: "Client" })],
      // A target id must be a string.
      [event({ targetId: 42 })],
      [event({ targetId: null })],
      // Targets must exist.
      [event({ targetKind: "task", targetId: "task-9" })],
      [event({ targetKind: "task", targetId: "client-1" })],
      [event({ targetKind: "engagement", targetId: "engagement-9" })],
      [event({ targetKind: "project", targetId: "project-9" })],
      [event({ targetKind: "item", targetId: "item-9" })],
      [event({ targetKind: "meeting", targetId: "meeting-9" })],
      [event({ targetKind: "meeting", targetId: "client-1" })],
      // Meetings are never archived or restored.
      [event({ action: "archive", targetKind: "meeting", targetId: "meeting-1" })],
      [event({ action: "restore", targetKind: "meeting", targetId: "meeting-1" })],
    ];
    for (const activity of single) {
      await assertRefused(
        dir,
        documentWithEveryFamily({ activity, nextActivityId: 2 }),
      );
    }
    // Duplicate IDs: the counter is valid either way, so the duplicate alone is
    // what refuses the journal.
    for (const activity of [
      [event({ id: 1 }), event({ id: 1, action: "edit" })],
      [event({ id: 2 }), event({ id: 2, action: "edit" })],
      [event({ id: 1 }), event({ id: 2, action: "edit" }), event({ id: 1 })],
    ]) {
      await assertRefused(
        dir,
        documentWithEveryFamily({ activity, nextActivityId: 3 }),
      );
    }
    // The same strict rules apply when parsing an event directly. These cases
    // need no document, so their target-existence cases are checked above.
    const perEventCases = [
      { ...event(), extra: true },
      { at: "2026-02-03T04:05:06.007Z", action: "create", targetKind: "client", targetId: "client-1" },
      { id: 1, action: "create", targetKind: "client", targetId: "client-1" },
      { id: 1, at: "2026-02-03T04:05:06.007Z", targetKind: "client", targetId: "client-1" },
      { id: 1, at: "2026-02-03T04:05:06.007Z", action: "create", targetId: "client-1" },
      { id: 1, at: "2026-02-03T04:05:06.007Z", action: "create", targetKind: "client" },
      "not an event",
      null,
      [event()],
      event({ id: 0 }),
      event({ id: -1 }),
      event({ id: 1.5 }),
      event({ id: Number.MAX_SAFE_INTEGER }),
      event({ id: Number.MAX_SAFE_INTEGER + 2 }),
      event({ id: "1" }),
      event({ id: null }),
      event({ at: "2026-02-03T04:05:06Z" }),
      event({ at: "2026-02-03T04:05:06.07Z" }),
      event({ at: "2026-02-03T04:05:06.007+00:00" }),
      event({ at: "2026-02-03T04:05:06.007" }),
      event({ at: "2026-02-03 04:05:06.007Z" }),
      event({ at: "2026-02-03T04:05:06.007Z\n" }),
      event({ at: "2026-02-03T04:05:06.007Z\r\n" }),
      event({ at: "2023-02-29T00:00:00.000Z" }),
      event({ at: "2026-13-01T00:00:00.000Z" }),
      event({ at: "2026-02-03T24:00:00.000Z" }),
      event({ at: "" }),
      event({ at: 1700000000000 }),
      event({ action: "delete" }),
      event({ action: "CREATE" }),
      event({ action: null }),
      event({ targetKind: "workspace" }),
      event({ targetKind: "Client" }),
      event({ targetId: 42 }),
      event({ targetId: null }),
      event({ action: "archive", targetKind: "meeting", targetId: "meeting-1" }),
      event({ action: "restore", targetKind: "meeting", targetId: "meeting-1" }),
    ];
    for (const value of perEventCases) {
      assert.throws(() => parseActivityEvent(value), ValidationError);
    }
    // A canonical UTC timestamp is accepted at the calendar extremes that are
    // real instants, including year zero.
    for (const at of [
      "0000-01-01T00:00:00.000Z",
      "0000-02-29T00:00:00.000Z",
      "2024-02-29T23:59:59.999Z",
      "9999-12-31T23:59:59.999Z",
    ]) {
      assert.equal(parseActivityEvent(event({ at })).at, at);
    }
  });

  it("D3: refuses a detailed edit whose destination belongs to another family", async () => {
    const dir = tempDir();
    await assertRefused(
      dir,
      documentWithEveryFamily({
        schemaVersion: 7,
        settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
        timeEntries: [],
        runningTimer: null,
        activity: [
          event({
            id: 1,
            at: "2027-01-02T09:00:00.000Z",
            action: "edit",
            targetKind: "task",
            targetId: "task-1",
            detail: { fields: ["status"], to: "closed" },
          }),
        ],
        nextActivityId: 2,
      }),
      /Stored activity journal is invalid/,
    );
  });

  it("accepts a stored journal whose events are not in id order", async () => {
    // Validation is about unique identity, not storage order: a journal with
    // ids 2 then 1 and a counter of 3 is a valid journal.
    const dir = tempDir();
    const activity = [
      event({ id: 2, action: "edit" }),
      event({ id: 1, action: "create" }),
    ];
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity, nextActivityId: 3 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock() });
    try {
      assert.deepEqual(store.snapshot().activity, activity);
    } finally {
      await store.close();
    }
  });

  it("refuses counter values that cannot advance past every event id", async () => {
    const dir = tempDir();
    const twoEvents = [event({ id: 1 }), event({ id: 2, action: "edit", targetId: "client-1" })];
    for (const nextActivityId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, "2", null]) {
      await assertRefused(dir, documentWithEveryFamily({ activity: twoEvents, nextActivityId }));
    }
    // A counter equal to or below an existing id would reproduce it.
    for (const nextActivityId of [1, 2]) {
      await assertRefused(dir, documentWithEveryFamily({ activity: twoEvents, nextActivityId }));
    }
    // A counter above the highest id is accepted and survives a save unchanged.
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: twoEvents, nextActivityId: 3 })),
      "utf8",
    );
    const store = await openStore(dir);
    try {
      assert.equal(store.snapshot().activity!.length, 2);
      await store.updateClient("client-1", { name: "Renamed" });
    } finally {
      await store.close();
    }
    assert.equal(store.snapshot().activity!.length, 3);
    assert.equal(JSON.parse(readFileSync(storePath(dir), "utf8")).nextActivityId, 4);
  });

  it("refuses an exhausted journal's event allocation and keeps its ceiling counter", async () => {
    // The highest usable event id is the ceiling minus one; the counter that
    // follows it is the ceiling itself, which the task allows as a stored
    // value. It is not clamped, and the exhausted journal can still be saved.
    // Every effective mutation is rejected with a PersistenceError before
    // anything is persisted or published, because the allocation is refused for
    // it. A no-op records no event and so needs no allocation: it saves as
    // before at the unchanged, exhausted counter.
    const dir = tempDir();
    const highest = Number.MAX_SAFE_INTEGER - 1;
    const activity = [event({ id: highest })];
    const content = JSON.stringify(
      documentWithEveryFamily({ activity, nextActivityId: Number.MAX_SAFE_INTEGER }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, { now: clock() });
    try {
      assert.deepEqual(store.snapshot().activity, activity);
      await assert.rejects(store.updateClient("client-1", { name: "Renamed" }), PersistenceError);
      await assert.rejects(store.createClient({ name: "New" }), PersistenceError);
      assert.deepEqual(store.snapshot().activity, activity);
      assert.equal(store.snapshot().clients[0].name, "Acme");
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
      // A no-op keeps normal save behaviour: it persists and records nothing.
      await store.setArchived("client", "client-1", false);
      assert.deepEqual(store.snapshot().activity, activity);
      assert.equal(
        JSON.parse(readFileSync(storePath(dir), "utf8")).nextActivityId,
        Number.MAX_SAFE_INTEGER,
      );
    } finally {
      await store.close();
    }

    const reopened = await openStore(dir);
    try {
      assert.equal(reopened.snapshot().activity![0].id, highest);
      assert.equal(
        JSON.parse(readFileSync(storePath(dir), "utf8")).nextActivityId,
        Number.MAX_SAFE_INTEGER,
      );
    } finally {
      await reopened.close();
    }
  });

  it("refuses journal allocation once the counter reaches the ceiling", () => {
    // Allocation at the ceiling fails and leaves the state unchanged: no event
    // is captured and the counter does not move past what can be represented.
    const state: { activity: ActivityEvent[]; nextActivityId: number } = {
      activity: [],
      nextActivityId: Number.MAX_SAFE_INTEGER,
    };
    assert.throws(() => allocateActivityId(state), ValidationError);
    assert.equal(state.nextActivityId, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(state.activity, []);

    // Allocation still advances below the ceiling, skipping a used id.
    const usable = { activity: [event({ id: 4 })], nextActivityId: 4 };
    assert.throws(() => allocateActivityId(usable), ValidationError);
    assert.equal(usable.nextActivityId, 4);
    assert.equal(allocateActivityId({ activity: [event({ id: 4 })], nextActivityId: 5 }), 5);
    const next = { activity: [], nextActivityId: 1 };
    assert.equal(allocateActivityId(next), 1);
    assert.equal(next.nextActivityId, 2);
  });

  it("exposes the fixed action and target lists", () => {
    assert.deepEqual(ACTIVITY_ACTIONS, ["create", "edit", "archive", "restore"]);
    assert.deepEqual(ACTIVITY_TARGET_KINDS, [
      "client",
      "engagement",
      "project",
      "task",
      "item",
      "meeting",
    ]);
  });

  it("preserves a corrupt file and releases the lock", async () => {
    const dir = tempDir();
    // Not valid JSON at all.
    const content = "{ this is not json";
    writeFileSync(storePath(dir), content, "utf8");
    await assert.rejects(openStore(dir), PersistenceError);
    assert.equal(readFileSync(storePath(dir), "utf8"), content, "stored file left untouched");
    await assertOwnershipReleased(dir);
    // A valid document whose journal is corrupt.
    for (const activity of [
      [event({ targetId: "client-9" })],
      [event({ id: 2 }), event({ id: 2 })],
      [event({ action: "archive", targetKind: "meeting", targetId: "meeting-1" })],
      [event({ at: "yesterday" })],
    ]) {
      await assertRefused(dir, documentWithEveryFamily({ activity }));
    }
  });

  it("keeps the journal counter separate from the record counters", async () => {
    const dir = tempDir();
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: [event({ id: 9 })], nextActivityId: 10 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock() });
    try {
      const task = await store.createTask({
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "Next task",
      });
      // Record ids continue from the record counters; the create's event takes
      // the journal's next id, not a record counter.
      assert.equal(task.id, "task-2");
      assert.equal(store.snapshot().activity![0].id, 9);
      assert.deepEqual(store.snapshot().activity![1], event({ id: 10, action: "create", targetKind: "task", targetId: "task-2" }));
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.nextIds.tasks, 3);
    assert.equal(saved.nextActivityId, 11);
    assert.deepEqual(saved.activity, [
      event({ id: 9 }),
      event({ id: 10, action: "create", targetKind: "task", targetId: "task-2" }),
    ]);
  });

  it("keeps a hand-built snapshot's missing journal as empty", async () => {
    // Existing hand-built snapshots omit `activity`. Typed as the production
    // Snapshot, the fixture only compiles because the interface makes the
    // journal optional; its absent journal is then read as empty.
    const withoutJournal: Snapshot = {
      clients: [],
      engagements: [],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
    };
    assert.equal(withoutJournal.activity, undefined);
    const store = await openStore(tempDir());
    try {
      assert.deepEqual(store.snapshot().activity, []);
    } finally {
      await store.close();
    }
  });

  it("appends one event with the next id below the retention limit", async () => {
    const dir = tempDir();
    const count = ACTIVITY_RETENTION_LIMIT - 1;
    const journal = journalOf(count);
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: journal, nextActivityId: count + 1 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock() });
    try {
      assert.deepEqual(store.snapshot().activity, journal);
      await store.updateClient("client-1", { name: "Renamed" });
      const grown = store.snapshot().activity!;
      assert.equal(grown.length, count + 1);
      assert.deepEqual(grown.slice(0, count), journal);
      assert.deepEqual(
        grown.at(-1),
        event({
          id: count + 1,
          action: "edit",
          targetKind: "client",
          targetId: "client-1",
          detail: { fields: ["name"] },
        }),
      );
      assert.equal(store.snapshot().clients[0].name, "Renamed");
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.activity.length, count + 1);
    assert.deepEqual(saved.activity.slice(0, count), journal);
    assert.equal(saved.nextActivityId, count + 2);
  });

  it("rolls off only the oldest event at the limit and advances the counter once", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT);
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock() });
    try {
      assert.deepEqual(store.snapshot().activity, journal);
      await store.updateClient("client-1", { name: "Renamed" });
      const retained = store.snapshot().activity!;
      assert.equal(retained.length, ACTIVITY_RETENTION_LIMIT);
      assert.deepEqual(retained.slice(0, -1), journal.slice(1));
      assert.deepEqual(
        retained.at(-1),
        event({
          id: journal.length + 1,
          action: "edit",
          targetKind: "client",
          targetId: "client-1",
          detail: { fields: ["name"] },
        }),
      );
      assert.equal(store.snapshot().clients[0].name, "Renamed");
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.activity.length, ACTIVITY_RETENTION_LIMIT);
    assert.deepEqual(saved.activity.slice(0, -1), journal.slice(1));
    assert.equal(saved.activity[saved.activity.length - 1]?.id, journal.length + 1);
    assert.equal(saved.nextActivityId, journal.length + 2);

    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, saved.activity);
      assert.equal(reopened.snapshot().clients[0].name, "Renamed");
    } finally {
      await reopened.close();
    }
  });

  it("keeps the retained events and counter intact on a read and a no-op save at the limit", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT);
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, { now: clock() });
    try {
      assert.deepEqual(store.snapshot().activity, journal);
      // A no-op archive request saves the same retained journal and allocates
      // nothing.
      await store.setArchived("client", "client-1", false);
      assert.deepEqual(store.snapshot().activity, journal);
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.deepEqual(saved.activity, journal);
    assert.equal(saved.nextActivityId, journal.length + 1);
  });

  it("opens and saves an older over-cap journal by array position, keeping the new event", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT + 100).reverse();
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal[0].id + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, { now: clock() });
    try {
      const retained = journal.slice(100);
      assert.deepEqual(store.snapshot().activity, retained);
      // Opening never rewrites the file, including the prefix retention would
      // discard on a later save.
      assert.equal(readFileSync(storePath(dir), "utf8"), content);

      // A no-op save persists the last 5,000 in their stored array order.
      await store.setArchived("client", "client-1", false);
      assert.deepEqual(store.snapshot().activity, retained);
      assert.deepEqual(
        JSON.parse(readFileSync(storePath(dir), "utf8")).activity,
        retained,
      );

      // An effective edit appends its event and keeps the newest window.
      await store.updateClient("client-1", { name: "Renamed" });
      const nextEvent = event({
        id: journal[0].id + 1,
        action: "edit",
        targetKind: "client",
        targetId: "client-1",
        detail: { fields: ["name"] },
      });
      const expected = [...journal.slice(101), nextEvent];
      assert.deepEqual(store.snapshot().activity, expected);
      const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
      assert.deepEqual(saved.activity, expected);
      assert.equal(saved.nextActivityId, journal[0].id + 2);
    } finally {
      await store.close();
    }
  });

  it("refuses a fault in the retained prefix or a counter that only the full journal fails", async () => {
    const dir = tempDir();
    const retained = journalOf(ACTIVITY_RETENTION_LIMIT);
    // Every fault is in the first entry that the retained window would drop.
    for (const activity of [
      [event({ id: 6000, at: "not-a-timestamp" }), ...retained],
      [event({ id: 6000, targetId: "client-9" }), ...retained],
      [event({ id: 1 }), ...retained],
    ]) {
      await assertRefused(
        dir,
        documentWithEveryFamily({ activity, nextActivityId: 6001 }),
      );
    }
    // The counter is below the highest id only in the discarded prefix, so
    // checking the exposed window alone would wrongly accept it.
    await assertRefused(
      dir,
      documentWithEveryFamily({
        activity: [event({ id: 6000 }), ...retained],
        nextActivityId: 5001,
      }),
      /Stored activity journal is invalid/,
    );
  });

  it("refuses a malformed detailed edit in the discarded prefix of an oversized journal", async () => {
    const dir = tempDir();
    // The malformed detail sits only in the entry the retained window drops, so
    // checking the exposed window alone would wrongly accept it.
    const malformed = event({
      id: 6000,
      action: "edit",
      targetKind: "task",
      targetId: "task-1",
      detail: { fields: ["status", "title"] },
    });
    await assertRefused(
      dir,
      documentWithEveryFamily({
        activity: [malformed, ...journalOf(ACTIVITY_RETENTION_LIMIT)],
        nextActivityId: 6001,
      }),
      /Stored activity journal is invalid/,
    );
  });

  it("rolls a failed save back to the full previous disk history", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT + 100);
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    let flushes = 0;
    const store = await openStore(dir, {
      platform: "linux",
      now: clock(),
      fs: {
        fsyncSync: (fd: number) => {
          flushes += 1;
          // The temporary file is flushed first; the directory flush after the
          // atomic replacement is the second call and fails once.
          if (flushes === 2) throw new Error("simulated directory flush failure");
          fsyncSyncImpl(fd);
        },
      },
    });
    try {
      await assert.rejects(store.updateClient("client-1", { name: "Rejected" }), PersistenceError);
      assert.deepEqual(store.snapshot().activity, journal.slice(100));
      assert.equal(store.snapshot().clients[0].name, "Acme");
      // The rollback restored the whole previous document, including its
      // prefix; only the file's serialization may differ.
      assert.deepEqual(JSON.parse(readFileSync(storePath(dir), "utf8")), JSON.parse(content));

      // A later save builds on the restored full history and writes the newest
      // window with its own event.
      await store.updateClient("client-1", { name: "Saved" });
      const nextEvent = event({
        id: journal.length + 1,
        action: "edit",
        targetKind: "client",
        targetId: "client-1",
        detail: { fields: ["name"] },
      });
      const expected = [...journal.slice(101), nextEvent];
      assert.deepEqual(store.snapshot().activity, expected);
      assert.deepEqual(
        JSON.parse(readFileSync(storePath(dir), "utf8")).activity,
        expected,
      );
    } finally {
      await store.close();
    }
  });

  it("blocks further writes when the rollback itself cannot be made durable", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT + 100);
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    let flushes = 0;
    const store = await openStore(dir, {
      platform: "linux",
      now: clock(),
      fs: {
        fsyncSync: (fd: number) => {
          flushes += 1;
          // The rejected save's directory flush and the rollback's own
          // directory flush both fail.
          if (flushes === 2 || flushes === 4) throw new Error("simulated directory flush failure");
          fsyncSyncImpl(fd);
        },
      },
    });
    try {
      await assert.rejects(store.updateClient("client-1", { name: "Rejected" }), (error: unknown) => {
        assert.ok(error instanceof PersistenceError);
        assert.match(error.message, /could not restore the previous state/i);
        return true;
      });
      assert.deepEqual(store.snapshot().activity, journal.slice(100));
      assert.equal(store.snapshot().clients[0].name, "Acme");
      await assert.rejects(store.updateClient("client-1", { name: "Later" }), PersistenceError);
      await assert.rejects(store.createClient({ name: "Later" }), PersistenceError);
      assert.deepEqual(store.snapshot().activity, journal.slice(100));
      assert.equal(store.snapshot().clients[0].name, "Acme");
    } finally {
      await store.close();
    }
    // The rollback wrote the previous full document back before its flush
    // failed, so reopening reads that history without a failed draft; only the
    // file's serialization may differ.
    assert.deepEqual(JSON.parse(readFileSync(storePath(dir), "utf8")), JSON.parse(content));
    const reopened = await openStore(dir);
    try {
      assert.deepEqual(reopened.snapshot().activity, journal.slice(100));
      assert.equal(reopened.snapshot().clients[0].name, "Acme");
    } finally {
      await reopened.close();
    }
  });

  it("keeps an event-earning transcript commit and a repeated import at the limit", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT);
    writeFileSync(
      storePath(dir),
      JSON.stringify(documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 })),
      "utf8",
    );
    const store = await openStore(dir, { now: clock() });
    try {
      const service = transcriptService(store);
      const input = { kind: "paste" as const, text: "Hello from the transcript" };
      const imported = await service.importTranscript(input, { meetingId: "meeting-1" });
      const retained = store.snapshot().activity!;
      assert.equal(retained.length, ACTIVITY_RETENTION_LIMIT);
      assert.deepEqual(retained.slice(0, -1), journal.slice(1));
      assert.deepEqual(
        retained.at(-1),
        event({
          id: journal.length + 1,
          action: "edit",
          targetKind: "meeting",
          targetId: "meeting-1",
          detail: { fields: ["transcript"] },
        }),
      );
      assert.equal(store.snapshot().transcripts?.length, 1);
      assert.equal(imported.transcript.id, store.snapshot().transcripts?.[0]?.id);

      // Repeating the exact import changes nothing: no event, no eviction and
      // no counter advance.
      await service.importTranscript(input, { meetingId: "meeting-1" });
      assert.deepEqual(store.snapshot().activity, retained);
      assert.equal(store.snapshot().transcripts?.length, 1);
    } finally {
      await store.close();
    }
    const saved = JSON.parse(readFileSync(storePath(dir), "utf8"));
    assert.equal(saved.activity.length, ACTIVITY_RETENTION_LIMIT);
    assert.deepEqual(saved.activity.slice(0, -1), journal.slice(1));
    assert.equal(saved.activity[saved.activity.length - 1]?.id, journal.length + 1);
    assert.equal(saved.nextActivityId, journal.length + 2);
    assert.equal(saved.transcripts.length, 1);
  });

  it("publishes no draft record when validation or allocation fails at the limit", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT);
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, { now: clock() });
    try {
      // A validation refusal at the cap publishes neither the record change nor
      // an eviction, and leaves the stored document untouched.
      await assert.rejects(store.updateClient("client-1", { name: "   " }), ValidationError);
      assert.deepEqual(store.snapshot().activity, journal);
      assert.equal(store.snapshot().clients[0].name, "Acme");
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
    } finally {
      await store.close();
    }

    const exhaustedDir = tempDir();
    const exhaustedContent = JSON.stringify(
      documentWithEveryFamily({
        activity: journal,
        nextActivityId: Number.MAX_SAFE_INTEGER,
      }),
    );
    writeFileSync(storePath(exhaustedDir), exhaustedContent, "utf8");
    const exhausted = await openStore(exhaustedDir, { now: clock() });
    try {
      // An exhausted counter refuses the whole effective mutation before any
      // write: no event, no eviction and no counter advance is published.
      await assert.rejects(
        exhausted.updateClient("client-1", { name: "Renamed" }),
        PersistenceError,
      );
      assert.deepEqual(exhausted.snapshot().activity, journal);
      assert.equal(exhausted.snapshot().clients[0].name, "Acme");
      assert.equal(readFileSync(storePath(exhaustedDir), "utf8"), exhaustedContent);
    } finally {
      await exhausted.close();
    }
  });

  it("publishes no event or eviction when the clock fails at the limit", async () => {
    const dir = tempDir();
    const journal = journalOf(ACTIVITY_RETENTION_LIMIT);
    const content = JSON.stringify(
      documentWithEveryFamily({ activity: journal, nextActivityId: journal.length + 1 }),
    );
    writeFileSync(storePath(dir), content, "utf8");
    const store = await openStore(dir, {
      now: () => {
        throw new Error("simulated clock failure");
      },
    });
    try {
      await assert.rejects(store.updateClient("client-1", { name: "Rejected" }), PersistenceError);
      assert.deepEqual(store.snapshot().activity, journal);
      assert.equal(store.snapshot().clients[0].name, "Acme");
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
    } finally {
      await store.close();
    }
  });
});
