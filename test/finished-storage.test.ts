/**
 * Completion dates on the shared task and work-item write path: the serialized
 * store commit owns the field, stamps it from the same validated clock reading
 * that stamps that commit's journal event, removes it when the record leaves the
 * finished state, and preserves it (or its legacy absence) on every other edit.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  openStore,
  PersistenceError,
  ValidationError,
  type Store,
} from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "finished-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** A local midday clock on the named day, as one fixed instant. */
function localMidday(year: number, month: number, day: number): () => Date {
  const at = new Date(year, month - 1, day, 12, 0, 0, 0);
  return () => at;
}

async function hierarchy(store: Store) {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
  const project = await store.createProject({ engagementId: engagement.id, name: "P" });
  return { client, engagement, project };
}

describe("finished dates: creation and editing into a finished state", () => {
  it("stamps a task created done and an item created closed, and returns the stamp", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: localMidday(2026, 12, 17) });
    let taskId: string;
    let itemId: string;
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Done at once",
        status: "done",
      });
      assert.equal(task.status, "done");
      assert.equal(task.finishedOn, "2026-12-17");
      taskId = task.id;

      const item = await store.createItem({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        kind: "decision",
        title: "Closed at once",
        state: "closed",
      });
      assert.equal(item.state, "closed");
      assert.equal(item.finishedOn, "2026-12-17");
      itemId = item.id;

      // An open task and an open item carry no date at all.
      const open = await store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Open" });
      assert.equal("finishedOn" in open, false);
      const openItem = await store.createItem({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        kind: "question",
        title: "Open item",
      });
      assert.equal("finishedOn" in openItem, false);

      // The activity event and the date describe the same instant.
      const events = store.snapshot().activity ?? [];
      assert.equal(events.length, 7, "three hierarchy creates, two tasks, two items");
      for (const event of events) {
        assert.match(event.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
      // The same record reference is returned and persisted: no second stamp.
      assert.equal(store.snapshot().tasks.find((t) => t.id === taskId)?.finishedOn, "2026-12-17");
      assert.equal(store.snapshot().items.find((i) => i.id === itemId)?.finishedOn, "2026-12-17");
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      const snapshot = reopened.snapshot();
      assert.equal(snapshot.tasks.find((t) => t.id === taskId)?.finishedOn, "2026-12-17");
      assert.equal(snapshot.items.find((i) => i.id === itemId)?.finishedOn, "2026-12-17");
    } finally {
      await reopened.close();
    }
  });

  it("keeps the stored date on a next-day title edit and other same-state edits", async () => {
    const dir = tempDir();
    let taskId: string;
    let itemId: string;
    let day = localMidday(2026, 12, 17);
    const store = await openStore(dir, { now: () => day() });
    try {
      const h = await hierarchy(store);
      const task = await store.updateTask(
        (await store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "T" })).id,
        { status: "done" },
      );
      assert.equal(task.finishedOn, "2026-12-17");
      taskId = task.id;
      const item = await store.updateItem(
        (await store.createItem({
          clientId: h.client.id,
          engagementId: h.engagement.id,
          kind: "blocker",
          title: "I",
        })).id,
        { state: "closed" },
      );
      itemId = item.id;
      assert.equal(item.finishedOn, "2026-12-17");

      day = localMidday(2026, 12, 18);
      const journalBefore = (store.snapshot().activity ?? []).length;
      const renamed = await store.updateTask(taskId, { title: "Renamed", owner: "Ada" });
      assert.equal(renamed.title, "Renamed");
      assert.equal(renamed.finishedOn, "2026-12-17");
      const sameStatus = await store.updateTask(taskId, { status: "done", context: "Context" });
      assert.equal(sameStatus.finishedOn, "2026-12-17");
      assert.equal((store.snapshot().activity ?? []).length, journalBefore + 2);

      const moved = await store.updateItem(itemId, { title: "Renamed item" });
      assert.equal(moved.finishedOn, "2026-12-17");
      const sameState = await store.updateItem(itemId, { state: "closed", context: "Resolved" });
      assert.equal(sameState.finishedOn, "2026-12-17");

      // Archive and restore preserve the date.
      await store.setArchived("task", taskId, true);
      await store.setArchived("item", itemId, true);
      assert.equal(store.snapshot().tasks.find((t) => t.id === taskId)?.finishedOn, "2026-12-17");
      assert.equal(store.snapshot().items.find((i) => i.id === itemId)?.finishedOn, "2026-12-17");
      await store.setArchived("task", taskId, false);
      await store.setArchived("item", itemId, false);
      assert.equal(store.snapshot().tasks.find((t) => t.id === taskId)?.finishedOn, "2026-12-17");
      assert.equal(store.snapshot().items.find((i) => i.id === itemId)?.finishedOn, "2026-12-17");
    } finally {
      await store.close();
    }
  });

  it("removes the date when the record leaves the finished state and restamps on refinishing", async () => {
    const dir = tempDir();
    let day = localMidday(2026, 12, 18);
    const store = await openStore(dir, { now: () => day() });
    try {
      const h = await hierarchy(store);
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "T",
        status: "waiting",
      });
      const item = await store.createItem({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        kind: "question",
        title: "I",
      });

      const done = await store.moveTask(task.id, "done", { kind: "all" });
      assert.equal(done.finishedOn, "2026-12-18");
      const closed = await store.updateItem(item.id, { state: "closed" });
      assert.equal(closed.finishedOn, "2026-12-18");

      // Reopening through the edit path drops the property from the record.
      const reopenedItem = await store.updateItem(item.id, { state: "open" });
      assert.equal("finishedOn" in reopenedItem, false);
      assert.equal("finishedOn" in store.snapshot().items.find((i) => i.id === item.id)!, false);

      // Moving a done task back to waiting drops the property too.
      const waiting = await store.moveTask(task.id, "waiting", { kind: "all" });
      assert.equal("finishedOn" in waiting, false);
      assert.equal("finishedOn" in store.snapshot().tasks.find((t) => t.id === task.id)!, false);

      // A same-status save of a done task that has no date stays undated.
      const undatedDone = store.snapshot().tasks.find((t) => t.id === task.id)!;
      assert.equal(undatedDone.status, "waiting");
      day = localMidday(2026, 12, 21);
      const refinished = await store.moveTask(task.id, "done", { kind: "all" });
      assert.equal(refinished.finishedOn, "2026-12-21");

      const itemRefinished = await store.updateItem(item.id, { state: "closed" });
      assert.equal(itemRefinished.finishedOn, "2026-12-21");
    } finally {
      await store.close();
    }
  });
});

describe("finished dates: validation, legacy absence and failure", () => {
  it("refuses stored dates on unfinished records and invalid dates, and keeps dates out of caller input", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: localMidday(2026, 12, 17) });
    try {
      const h = await hierarchy(store);
      const open = await store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Open" });
      // Caller-supplied dates are not part of any create or edit input.
      const withDate = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Told",
        status: "done",
        finishedOn: "2020-01-01",
      } as never);
      assert.equal(withDate.finishedOn, "2026-12-17");
      const edited = await store.updateTask(open.id, {
        status: "done",
        finishedOn: "2020-01-01",
      } as never);
      assert.equal(edited.finishedOn, "2026-12-17");
      const reopened = await store.updateTask(open.id, { status: "open" });
      assert.equal("finishedOn" in reopened, false);
      const editedOpen = await store.updateTask(open.id, {
        title: "Still open",
        finishedOn: "2020-01-01",
      } as never);
      assert.equal("finishedOn" in editedOpen, false, "a supplied date on an unfinished record is dropped");
      const item = await store.createItem({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        kind: "question",
        title: "I",
      });
      const supplied = await store.updateItem(item.id, {
        state: "closed",
        finishedOn: "2020-01-01",
      } as never);
      assert.equal(supplied.finishedOn, "2026-12-17");
    } finally {
      await store.close();
    }

    for (const [field, value] of [
      ["finishedOn", "2023-02-29"],
      ["finishedOn", "2026-13-01"],
      ["finishedOn", "yesterday"],
      ["finishedOn", 20261217],
    ] as const) {
      const badDir = tempDir();
      const content = JSON.stringify({
        schemaVersion: 6,
        clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
        engagements: [{ id: "engagement-1", clientId: "client-1", name: "E", objectives: "", status: "planned" }],
        projects: [],
        tasks: [
          {
            id: "task-1",
            clientId: "client-1",
            engagementId: "engagement-1",
            title: "Done",
            status: "done",
            priority: "normal",
            owner: "",
            context: "",
            [field]: value,
          },
        ],
        items: [],
        meetings: [],
        nextIds: { clients: 2, engagements: 2, tasks: 2 },
      });
      writeFileSync(storePath(badDir), content, "utf8");
      await assert.rejects(openStore(badDir), PersistenceError, `${String(value)} is refused`);
    }

    // A date on an unfinished record is refused on load.
    const openDateDir = tempDir();
    writeFileSync(
      storePath(openDateDir),
      JSON.stringify({
        schemaVersion: 6,
        clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
        engagements: [{ id: "engagement-1", clientId: "client-1", name: "E", objectives: "", status: "planned" }],
        projects: [],
        tasks: [
          {
            id: "task-1",
            clientId: "client-1",
            engagementId: "engagement-1",
            title: "Open",
            status: "open",
            priority: "normal",
            owner: "",
            context: "",
            finishedOn: "2026-12-17",
          },
        ],
        items: [],
        meetings: [],
        nextIds: { clients: 2, engagements: 2, tasks: 2 },
      }),
      "utf8",
    );
    await assert.rejects(openStore(openDateDir), PersistenceError);
  });

  it("accepts an undated version-6 finished record and keeps it undated on saves", async () => {
    const dir = tempDir();
    writeFileSync(
      storePath(dir),
      JSON.stringify({
        schemaVersion: 6,
        clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
        engagements: [{ id: "engagement-1", clientId: "client-1", name: "E", objectives: "", status: "planned" }],
        projects: [],
        tasks: [
          { id: "task-3", clientId: "client-1", engagementId: "engagement-1", title: "Legacy done", status: "done", priority: "normal", owner: "", context: "" },
        ],
        items: [
          { id: "item-3", clientId: "client-1", engagementId: "engagement-1", kind: "decision", title: "Legacy closed", context: "", state: "closed" },
        ],
        meetings: [],
        activity: [],
        nextActivityId: 1,
        transcripts: [],
        nextIds: { clients: 2, engagements: 2, tasks: 4, items: 4 },
      }),
      "utf8",
    );
    const store = await openStore(dir, { now: localMidday(2026, 12, 20) });
    try {
      const snapshot = store.snapshot();
      assert.equal(snapshot.tasks[0].status, "done");
      assert.equal("finishedOn" in snapshot.tasks[0], false);
      assert.equal(snapshot.items[0].state, "closed");
      assert.equal("finishedOn" in snapshot.items[0], false);

      // A same-status save invents no date and records no event.
      const same = await store.updateTask("task-3", { status: "done" });
      assert.equal("finishedOn" in same, false);
      assert.equal((store.snapshot().activity ?? []).length, 0);

      // A context edit of the closed item keeps it undated and records one edit.
      const edited = await store.updateItem("item-3", { context: "Edited" });
      assert.equal("finishedOn" in edited, false);
      assert.equal(edited.state, "closed");
      const journal = store.snapshot().activity ?? [];
      assert.equal(journal.length, 1);
      assert.equal(journal[0].action, "edit");
      assert.equal(journal[0].targetKind, "item");
      assert.equal(journal[0].targetId, "item-3");
    } finally {
      await store.close();
    }
  });

  it("refuses a finishedOn date in a pre-6 stored document", async () => {
    for (const version of [5, 4, 3]) {
      const dir = tempDir();
      const document: Record<string, unknown> = {
        schemaVersion: version,
        clients: [{ id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
        engagements: [{ id: "engagement-1", clientId: "client-1", name: "E", objectives: "", status: "planned" }],
        projects: [],
        tasks: [
          {
            id: "task-1",
            clientId: "client-1",
            engagementId: "engagement-1",
            title: "Done",
            status: "done",
            priority: "normal",
            owner: "",
            context: "",
            finishedOn: "2026-12-17",
          },
        ],
        items: [],
        meetings: [],
        nextIds: { clients: 2, engagements: 2, tasks: 2 },
      };
      if (version >= 4) {
        document.activity = [];
        document.nextActivityId = 1;
      }
      const content = JSON.stringify(document);
      writeFileSync(storePath(dir), content, "utf8");
      await assert.rejects(openStore(dir), PersistenceError, `version ${version} refuses finishedOn`);
      assert.equal(readFileSync(storePath(dir), "utf8"), content);
    }
  });

  it("publishes nothing when the save fails while stamping a completion date", async () => {
    const dir = tempDir();
    const setup = await openStore(dir);
    try {
      const h = await setup.createClient({ name: "Acme" });
      await setup.createEngagement({ clientId: h.id, name: "Eng" });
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
    const store = await openStore(dir, { fs: failing, now: localMidday(2026, 12, 17) });
    const journalBefore = (store.snapshot().activity ?? []).length;
    try {
      await assert.rejects(
        store.createTask({
          clientId: "client-1",
          engagementId: "engagement-1",
          title: "Fails",
          status: "done",
        }),
        PersistenceError,
      );
      assert.equal(store.snapshot().tasks.length, 0, "nothing was published");
      assert.equal(
        (store.snapshot().activity ?? []).length,
        journalBefore,
        "no event was published",
      );
    } finally {
      await store.close();
    }
    assert.equal(readFileSync(storePath(dir), "utf8"), saved);
    // The file still opens as it was, with no stamped date behind.
    const reopened = await openStore(dir);
    try {
      assert.equal(reopened.snapshot().tasks.length, 0);
    } finally {
      await reopened.close();
    }
  });

  it("stamps the local day of a non-UTC midnight from the one instant the event carries", async () => {
    const dir = tempDir();
    // Local just after midnight on 18 December: the UTC instant still falls on
    // the 17th in a negative-offset zone, so the local day is what is recorded.
    const at = new Date(2026, 11, 18, 0, 0, 30, 0);
    let reads = 0;
    const store = await openStore(dir, {
      now: () => {
        reads += 1;
        return at;
      },
    });
    try {
      const h = await hierarchy(store);
      const readsBefore = reads;
      const task = await store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Midnight",
        status: "done",
      });
      assert.equal(reads, readsBefore + 1, "the clock is read exactly once for the commit");
      const events = store.snapshot().activity ?? [];
      const event = events.at(-1)!;
      assert.equal(event.at, at.toISOString());
      const localDay = `${String(at.getFullYear()).padStart(4, "0")}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
      assert.equal(task.finishedOn, localDay);
      assert.equal(task.finishedOn, "2026-12-18");
    } finally {
      await store.close();
    }
  });

  it("refuses a caller-supplied date on a create through the type-level input", async () => {
    const store = await openStore(tempDir(), { now: localMidday(2026, 12, 17) });
    try {
      const h = await hierarchy(store);
      await assert.rejects(
        store.createTask({
          clientId: h.client.id,
          engagementId: h.engagement.id,
          title: " ",
          status: "done",
        }),
        ValidationError,
      );
    } finally {
      await store.close();
    }
  });
});
