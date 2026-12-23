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
