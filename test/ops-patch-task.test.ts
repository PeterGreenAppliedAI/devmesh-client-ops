/**
 * The `patch_task` operation of the loopback JSON endpoint and the MCP bridge:
 * one closed edit that copies only supplied editable fields into the store's
 * partial task edit and reports the saved task beside the actual scalar changes.
 *
 * Every scenario uses the reusable fixture of `test/mcp-harness.ts` with
 * invented fixtures. The store's own clock is pinned so completion dates and
 * activity instants are deterministic, and refusals are compared with the
 * previous snapshot, the committed `workspace.json` bytes and the activity
 * journal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { patchTaskOperation } from "../src/ops-writes.ts";
import type { Snapshot, Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

/** The committed workspace document: an independent view of what was saved. */
function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

async function withStoreClock(
  run: (started: McpHarness, clock: { at: (iso: string) => void }) => Promise<void>,
): Promise<void> {
  let now = new Date(2026, 11, 20, 12);
  const started = await startHarness({ storeNow: () => now });
  opened.push(started);
  const clock = {
    at(iso: string): void {
      now = new Date(iso);
    },
  };
  try {
    await run(started, clock);
  } finally {
    await started.close();
  }
}

/** Seed North / Build / Launch and one visible task in it. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Prepare outline",
    status: "waiting",
    priority: "high",
    owner: "Mira",
    dueDate: "2026-12-24",
    context: "Keep the appendix",
  });
}

describe("store: the queued beforeEdit callback", () => {
  it("runs once in the queue against a detached frozen pre-edit snapshot", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const seen: Snapshot[] = [];
      await started.store.updateTask("task-1", { title: "Revised outline" }, (snapshot) => {
        seen.push(snapshot);
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        assert.equal(Object.isFrozen(snapshot.tasks), true, "the snapshot's task list is frozen");
        const task = snapshot.tasks.find((entry) => entry.id === "task-1");
        assert.ok(task !== undefined);
        assert.equal(task.title, "Prepare outline", "the callback sees the pre-edit record");
        assert.throws(() => {
          (task as { title: string }).title = "Tampered";
        }, "the snapshot cannot be edited by the callback");
        assert.notEqual(snapshot, started.store.snapshot(), "the snapshot is detached from the store's own");
      });
      assert.equal(seen.length, 1, "the callback runs exactly once");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Revised outline");
    });
  });

  it("aborts the commit when the callback throws, keeping bytes and activity, and a later plain edit still succeeds", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      await assert.rejects(
        started.store.updateTask("task-1", { title: "Never saved" }, () => {
          throw new Error("refused before the edit");
        }),
        /refused before the edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "a refusal preserves the snapshot");
      assert.equal(committed(started), documentBefore, "a refusal preserves the committed bytes");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a refusal records no activity");

      const saved = await started.store.updateTask("task-1", { title: "Plain edit" });
      assert.equal(saved.title, "Plain edit", "a subsequent two-argument edit succeeds");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Plain edit");
    });
  });
});

describe("operations: patch_task directly", () => {
  it("edits only the due date, keeping a dated note and every other field untouched", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.addTaskNote("task-1", "Outline approved");
      const original = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(original !== undefined);

      const result = await patchTaskOperation(started.store, { taskId: "task-1", dueDate: "2026-12-28" });
      assert.deepEqual(result.changes, { dueDate: { old: "2026-12-24", new: "2026-12-28" } });
      assert.equal(result.task.dueDate, "2026-12-28");
      assert.equal(result.task.title, "Prepare outline");
      assert.equal(result.task.owner, "Mira");
      assert.equal(result.task.status, "waiting");
      assert.equal(result.task.priority, "high");
      assert.equal(result.task.context, "Keep the appendix");
      assert.equal(result.task.projectId, "project-1");
      assert.deepEqual(result.task.scope, {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });

      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.deepEqual(stored, { ...original, dueDate: "2026-12-28" }, "only the date is replaced");
      assert.deepEqual(stored.notes, [{ text: "Outline approved", at: "2026-12-20T12:00:00.000Z" }]);
    });
  });

  it("keeps literal multiline context, replaces the complete context, clears text and removes a blank date", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const literal = "  Line one\nLine two  ";
      const replaced = await patchTaskOperation(started.store, { taskId: "task-1", context: literal });
      assert.deepEqual(replaced.changes, { context: { old: "Keep the appendix", new: literal } });
      assert.equal(replaced.task.context, literal, "context is stored literally and replaces the whole value");
      assert.equal(replaced.task.owner, "Mira", "omitted fields are preserved");

      const blanked = await patchTaskOperation(started.store, { taskId: "task-1", owner: "", context: "" });
      assert.deepEqual(blanked.changes, {
        owner: { old: "Mira", new: "" },
        context: { old: literal, new: "" },
      });
      assert.equal(blanked.task.owner, "");
      assert.equal(blanked.task.context, "");

      const undated = await patchTaskOperation(started.store, { taskId: "task-1", dueDate: "" });
      assert.deepEqual(undated.changes, { dueDate: { old: "2026-12-24", new: null } });
      assert.equal("dueDate" in undated.task, false, "a blank date removes the optional field");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.dueDate, undefined);
      assert.equal(stored?.title, "Prepare outline", "the title stays as stored");
    });
  });

  it("reports an empty change map and keeps the activity count on a same-value submission", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;
      const documentBefore = committed(started);
      const result = await patchTaskOperation(started.store, { taskId: "task-1", title: "Prepare outline" });
      assert.deepEqual(result.changes, {}, "no difference means no change pair");
      assert.equal(result.task.title, "Prepare outline");
      assert.equal(started.store.snapshot().activity?.length ?? 0, activityBefore, "a same-value edit records nothing");
      assert.equal(committed(started), documentBefore, "a same-value edit writes the same document");
    });
  });

  it("refuses an empty edit and unknown or effectively archived targets", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-1" }),
        /Supply at least one field to change\./,
      );
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-99", title: "Nowhere" }),
        /Unknown task task-99\./,
      );
      await started.store.setArchived("task", "task-1", true);
      await assert.rejects(
        patchTaskOperation(started.store, { taskId: "task-1", title: "Hidden" }),
        /Unknown task task-1\./,
      );
    });
  });

  it("queues two edits without awaiting the first and reports the first saved value as the second old value", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const first = patchTaskOperation(started.store, { taskId: "task-1", title: "First saved" });
      const second = patchTaskOperation(started.store, { taskId: "task-1", title: "Second saved" });
      const [firstResult, secondResult] = await Promise.all([first, second]);
      assert.deepEqual(firstResult.changes, { title: { old: "Prepare outline", new: "First saved" } });
      assert.deepEqual(secondResult.changes, { title: { old: "First saved", new: "Second saved" } });
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.equal(stored?.title, "Second saved");
    });
  });
});
