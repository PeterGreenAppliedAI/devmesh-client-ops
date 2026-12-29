/**
 * The `patch_work_item` and `patch_meeting` operations of the loopback JSON
 * endpoint and the MCP bridge: two closed edits that copy only supplied editable
 * fields into the store's partial work-record edits and report the saved record
 * beside the actual scalar changes.
 *
 * Every scenario uses the reusable fixture of `test/mcp-harness.ts` with invented
 * data. The store's own clock is pinned so completion dates and activity instants
 * are deterministic, and refusals are compared with the previous snapshot, the
 * committed `workspace.json` bytes, the activity journal and the transcripts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation } from "../src/ops-api.ts";
import { findOperation } from "../src/ops-tools.ts";
import { patchMeetingOperation, patchWorkItemOperation } from "../src/ops-writes.ts";
import type { Snapshot, Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { get } from "./fixtures/transcript-http.ts";
import { readRecord } from "./record-page.ts";

type Json = Record<string, unknown>;

/** The raw HTTP reply of one loopback POST /api/ops request. */
interface RawReply {
  readonly status: number;
  readonly body: string;
}

function postJson(origin: string, payload: unknown): Promise<RawReply> {
  const url = new URL(origin);
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        method: "POST",
        path: "/api/ops",
        headers: {
          host: url.host,
          "content-type": "application/json",
          origin,
          "content-length": String(Buffer.byteLength(body)),
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

function settle(reply: ReturnType<typeof runOperation>): Promise<{ readonly status: number; readonly body: string }> {
  return Promise.resolve(reply);
}

/** The one text block of an SDK tool result. */
function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

function obj(value: unknown): Json {
  return value as Json;
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

/** The committed workspace document: an independent view of what was saved. */
function committed(started: McpHarness): string {
  return readFileSync(join(started.directory, "workspace.json"), "utf8");
}

async function withStoreClock(
  run: (started: McpHarness, clock: { day: (month: number, day: number) => void }) => Promise<void>,
): Promise<void> {
  let now = new Date(2026, 11, 20, 12);
  const started = await startHarness({ storeNow: () => now });
  opened.push(started);
  const clock = {
    day(month: number, day: number): void {
      now = new Date(2026, month - 1, day, 12);
    },
  };
  try {
    await run(started, clock);
  } finally {
    await started.close();
  }
}

/**
 * Seed North / Build / Support with projects Launch, Renewals, Paused and
 * Expansion, one question work item item-1 and one meeting meeting-1.
 */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createEngagement({ clientId: "client-1", name: "Support" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createProject({ engagementId: "engagement-2", name: "Renewals" });
  await store.createProject({ engagementId: "engagement-1", name: "Paused" });
  await store.createProject({ engagementId: "engagement-1", name: "Expansion" });
  await store.createItem({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    kind: "question",
    title: "Pick a date",
    context: "Ask Rowan",
    state: "open",
  });
  await store.createMeeting({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Pilot review",
    date: "2026-12-22",
    notes: "Keep agenda. Send draft.",
  });
}

function itemRecord(started: McpHarness, id = "item-1"): Json {
  const item = started.store.snapshot().items.find((entry) => entry.id === id);
  assert.ok(item !== undefined, `the snapshot holds ${id}`);
  return item as unknown as Json;
}

function meetingRecord(started: McpHarness, id = "meeting-1"): Json {
  const meeting = started.store.snapshot().meetings.find((entry) => entry.id === id);
  assert.ok(meeting !== undefined, `the snapshot holds ${id}`);
  return meeting as unknown as Json;
}

function activityCount(started: McpHarness): number {
  return started.store.snapshot().activity?.length ?? 0;
}

async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

describe("store: the queued beforeEdit callback on updateItem and updateMeeting", () => {
  it("runs once against a detached frozen snapshot, aborts on a throw and keeps two-argument edits", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const seen: Snapshot[] = [];
      await started.store.updateItem("item-1", { title: "Choose launch day" }, (snapshot) => {
        seen.push(snapshot);
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        const item = snapshot.items.find((entry) => entry.id === "item-1");
        assert.ok(item !== undefined);
        assert.equal(item.title, "Pick a date", "the callback sees the pre-edit record");
        assert.throws(() => {
          (item as { title: string }).title = "Tampered";
        }, "the snapshot cannot be edited by the callback");
        assert.notEqual(snapshot, started.store.snapshot(), "the snapshot is detached");
      });
      assert.equal(seen.length, 1, "the callback runs exactly once");
      assert.equal(itemRecord(started)["title"], "Choose launch day");

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      await assert.rejects(
        started.store.updateItem("item-1", { title: "Never saved" }, () => {
          throw new Error("refused item edit");
        }),
        /refused item edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(activityCount(started), activityBefore, "a refusal records no activity");
      const plain = await started.store.updateItem("item-1", { context: "Ask Mira" });
      assert.equal(plain.context, "Ask Mira", "a subsequent two-argument item edit succeeds");
    });
  });

  it("runs once for a meeting edit, aborts on a throw and keeps the transcript snapshot equal", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const transcriptsBefore = JSON.stringify(started.store.snapshot().transcripts ?? []);
      const seen: Snapshot[] = [];
      await started.store.updateMeeting("meeting-1", { notes: "Keep agenda. Send final copy." }, (snapshot) => {
        seen.push(snapshot);
        assert.equal(Object.isFrozen(snapshot), true, "the queued snapshot is frozen");
        const meeting = snapshot.meetings.find((entry) => entry.id === "meeting-1");
        assert.ok(meeting !== undefined);
        assert.equal(meeting.notes, "Keep agenda. Send draft.", "the callback sees the pre-edit notes");
        assert.notEqual(snapshot, started.store.snapshot(), "the snapshot is detached");
      });
      assert.equal(seen.length, 1);
      assert.equal(meetingRecord(started)["notes"], "Keep agenda. Send final copy.");
      assert.equal(JSON.stringify(started.store.snapshot().transcripts ?? []), transcriptsBefore);

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      await assert.rejects(
        started.store.updateMeeting("meeting-1", { notes: "Never saved" }, () => {
          throw new Error("refused meeting edit");
        }),
        /refused meeting edit/,
      );
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(activityCount(started), activityBefore);
      assert.equal(JSON.stringify(started.store.snapshot().transcripts ?? []), transcriptsBefore);
      const plain = await started.store.updateMeeting("meeting-1", { title: "Review pilot" });
      assert.equal(plain.title, "Review pilot", "a subsequent two-argument meeting edit succeeds");
    });
  });
});

describe("operations: patch_work_item directly", () => {
  it("refuses a blank title, then retries and reports only the changed title", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const original = itemRecord(started);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      await assert.rejects(patchWorkItemOperation(started.store, { itemId: "item-1", title: "   " }), /Title is required/);
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "a refusal keeps the snapshot");
      assert.equal(committed(started), documentBefore, "a refusal keeps the committed bytes");
      assert.equal(activityCount(started), activityBefore, "a refusal records no activity");

      const result = await patchWorkItemOperation(started.store, { itemId: "item-1", title: "Choose launch day" });
      assert.deepEqual(result.changes, { title: { old: "Pick a date", new: "Choose launch day" } });
      assert.equal(result.item.title, "Choose launch day");
      assert.equal(result.item.kind, "question");
      assert.equal(result.item.state, "open");
      assert.equal(result.item.context, "Ask Rowan");
      assert.equal(result.item.projectId, "project-1");
      assert.deepEqual(result.item.scope, {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      assert.deepEqual(itemRecord(started), { ...original, title: "Choose launch day" });
    });
  });

  it("keeps literal multiline context, replaces it whole and clears it", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const literal = "  Line one\nLine two  ";
      const replaced = await patchWorkItemOperation(started.store, { itemId: "item-1", context: literal });
      assert.deepEqual(replaced.changes, { context: { old: "Ask Rowan", new: literal } });
      assert.equal(replaced.item.context, literal, "context is stored literally and replaces the whole value");
      assert.equal(replaced.item.title, "Pick a date", "omitted fields are preserved");

      const blanked = await patchWorkItemOperation(started.store, { itemId: "item-1", context: "" });
      assert.deepEqual(blanked.changes, { context: { old: literal, new: "" } });
      assert.equal(blanked.item.context, "");
    });
  });

  it("refuses invalid enums and a blank kind, reports a same-value map and keeps the record", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ itemId: "item-1", kind: "nope" }, /Choose a valid kind/],
        [{ itemId: "item-1", kind: "" }, /Choose a valid kind/],
        [{ itemId: "item-1", state: "done" }, /Choose a valid state/],
        [{ itemId: "item-1", state: "" }, /Choose a valid state/],
        [{ itemId: "item-1", title: "Revised", kind: "nope" }, /Choose a valid kind/],
        [{ itemId: "item-1" }, /Supply at least one field to change\./],
      ];
      for (const [args, reason] of cases) {
        await assert.rejects(patchWorkItemOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the committed bytes`);
        assert.equal(activityCount(started), activityBefore, `${JSON.stringify(args)} records no activity`);
      }

      const unchanged = await patchWorkItemOperation(started.store, { itemId: "item-1", kind: "question" });
      assert.deepEqual(unchanged.changes, {}, "no difference means no change pair");
      assert.equal(activityCount(started), activityBefore, "a same-value edit records nothing");
      assert.equal(committed(started), documentBefore, "a same-value edit writes the same document");
    });
  });

  it("reports closing and reopening against the pinned clock and keeps a completion date on a title edit", async () => {
    await withStoreClock(async (started, clock) => {
      await seed(started.store);

      clock.day(12, 21);
      const closed = await patchWorkItemOperation(started.store, { itemId: "item-1", state: "closed" });
      assert.deepEqual(closed.changes, {
        state: { old: "open", new: "closed" },
        finishedOn: { old: null, new: "2026-12-21" },
      });
      assert.equal(closed.item.finishedOn, "2026-12-21");
      assert.equal(itemRecord(started)["finishedOn"], "2026-12-21");

      // A title-only edit keeps the existing completion date and reports only the title.
      const retitled = await patchWorkItemOperation(started.store, { itemId: "item-1", title: "Pick launch week" });
      assert.deepEqual(retitled.changes, { title: { old: "Pick a date", new: "Pick launch week" } });
      assert.equal(retitled.item.finishedOn, "2026-12-21");
      assert.equal(itemRecord(started)["finishedOn"], "2026-12-21");

      clock.day(12, 22);
      const reopened = await patchWorkItemOperation(started.store, { itemId: "item-1", state: "open" });
      assert.deepEqual(reopened.changes, {
        state: { old: "closed", new: "open" },
        finishedOn: { old: "2026-12-21", new: null },
      });
      assert.equal("finishedOn" in reopened.item, false);
      assert.equal(itemRecord(started)["finishedOn"], undefined);
      const activity = started.store.snapshot().activity ?? [];
      const last = activity[activity.length - 1];
      assert.equal(last?.action, "edit");
      assert.equal(last?.targetKind, "item");
      assert.equal(last?.targetId, "item-1");
    });
  });
});

describe("operations: patch_meeting directly", () => {
  it("replaces notes literally, allows empty notes and keeps omitted fields untouched", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const result = await patchMeetingOperation(started.store, { meetingId: "meeting-1", notes: "Keep agenda. Send final copy." });
      assert.deepEqual(result.changes, {
        notes: { old: "Keep agenda. Send draft.", new: "Keep agenda. Send final copy." },
      });
      assert.equal(result.meeting.title, "Pilot review");
      assert.equal(result.meeting.date, "2026-12-22");
      assert.equal(result.meeting.projectId, "project-1");
      assert.deepEqual(result.meeting.scope, {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });

      const literal = "  First line\nSecond line  ";
      const multiline = await patchMeetingOperation(started.store, { meetingId: "meeting-1", notes: literal });
      assert.deepEqual(multiline.changes, {
        notes: { old: "Keep agenda. Send final copy.", new: literal },
      });
      assert.equal(multiline.meeting.notes, literal);

      const cleared = await patchMeetingOperation(started.store, { meetingId: "meeting-1", notes: "" });
      assert.deepEqual(cleared.changes, { notes: { old: literal, new: "" } });
      assert.equal(meetingRecord(started)["notes"], "");
      assert.equal(meetingRecord(started)["title"], "Pilot review", "omitted fields stay as stored");
      assert.equal(meetingRecord(started)["date"], "2026-12-22");
    });
  });

  it("changes a meeting date, refuses blank and impossible dates and blank titles, and reports same-value submissions", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const moved = await patchMeetingOperation(started.store, { meetingId: "meeting-1", date: "2027-01-05" });
      assert.deepEqual(moved.changes, { date: { old: "2026-12-22", new: "2027-01-05" } });
      assert.equal(moved.meeting.date, "2027-01-05");
      assert.equal(meetingRecord(started)["date"], "2027-01-05");
      assert.equal(meetingRecord(started)["title"], "Pilot review", "the title stays as stored");
      assert.equal(meetingRecord(started)["notes"], "Keep agenda. Send draft.", "the notes stay as stored");

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ meetingId: "meeting-1", date: "" }, /Enter a valid date for date/],
        [{ meetingId: "meeting-1", date: "22-12-2026" }, /Enter a valid date for date/],
        [{ meetingId: "meeting-1", date: "2026-02-30" }, /Enter a valid date for date/],
        [{ meetingId: "meeting-1", date: "2026-13-01" }, /Enter a valid date for date/],
        [{ meetingId: "meeting-1", title: "   " }, /Title is required/],
        [{ meetingId: "meeting-1", notes: "Revised", date: "2026-02-30" }, /Enter a valid date for date/],
        [{ meetingId: "meeting-1" }, /Supply at least one field to change\./],
      ];
      for (const [args, reason] of cases) {
        await assert.rejects(patchMeetingOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the committed bytes`);
        assert.equal(activityCount(started), activityBefore, `${JSON.stringify(args)} records no activity`);
      }

      const unchanged = await patchMeetingOperation(started.store, { meetingId: "meeting-1", title: "Pilot review" });
      assert.deepEqual(unchanged.changes, {}, "a same-value submission reports no change pair");
      assert.equal(activityCount(started), activityBefore);
    });
  });
});

describe("operations: patch_work_item and patch_meeting project selection and visibility", () => {
  it("refuses an archived project selection, then applies a corrected one from the original link", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-3", true);
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      await assert.rejects(
        patchWorkItemOperation(started.store, { itemId: "item-1", projectId: "project-3" }),
        /No project with id "project-3"/,
      );
      assert.equal(committed(started), documentBefore, "the refusal keeps the committed bytes");
      assert.equal(activityCount(started), activityBefore, "the refusal records no activity");
      assert.equal(itemRecord(started)["projectId"], "project-1", "the link stays as stored");

      const corrected = await patchWorkItemOperation(started.store, { itemId: "item-1", projectId: "project-4" });
      assert.deepEqual(corrected.changes, { projectId: { old: "project-1", new: "project-4" } });
      assert.equal(itemRecord(started)["projectId"], "project-4");
    });
  });

  it("D2: applies both project-only patches behind a queued project restoration in the same turn", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-3", true);
      const restore = started.store.setArchived("project", "project-3", false);
      const itemPatch = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("patch_work_item", {
        itemId: "item-1",
        projectId: "project-3",
      }));
      const meetingPatch = runOperation(started.store, () => new Date(2026, 11, 20, 12), bytes("patch_meeting", {
        meetingId: "meeting-1",
        projectId: "project-3",
      }));
      const [, itemReply, meetingReply] = await Promise.all([restore, settle(itemPatch), settle(meetingPatch)]);
      assert.equal(itemReply.status, 200, itemReply.body);
      assert.equal(meetingReply.status, 200, meetingReply.body);
      const itemResult = obj(obj(JSON.parse(itemReply.body))["result"]);
      assert.deepEqual(itemResult["changes"], { projectId: { old: "project-1", new: "project-3" } });
      const meetingResult = obj(obj(JSON.parse(meetingReply.body))["result"]);
      assert.deepEqual(meetingResult["changes"], { projectId: { old: "project-1", new: "project-3" } });
      assert.equal(itemRecord(started)["projectId"], "project-3");
      assert.equal(meetingRecord(started)["projectId"], "project-3");
    });
  });

  it("clears, assigns and reassigns a project link within the same engagement", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);

      const clearedItem = await patchWorkItemOperation(started.store, { itemId: "item-1", projectId: "" });
      assert.deepEqual(clearedItem.changes, { projectId: { old: "project-1", new: null } });
      assert.equal("projectId" in clearedItem.item, false);
      assert.equal(clearedItem.item.scope.project, null);
      const assignedItem = await patchWorkItemOperation(started.store, { itemId: "item-1", projectId: "project-3" });
      assert.deepEqual(assignedItem.changes, { projectId: { old: null, new: "project-3" } });
      assert.deepEqual(assignedItem.item.scope.project, { id: "project-3", name: "Paused" });
      const reassignedItem = await patchWorkItemOperation(started.store, { itemId: "item-1", projectId: "project-4" });
      assert.deepEqual(reassignedItem.changes, { projectId: { old: "project-3", new: "project-4" } });
      assert.equal(itemRecord(started)["projectId"], "project-4");

      const clearedMeeting = await patchMeetingOperation(started.store, { meetingId: "meeting-1", projectId: "" });
      assert.deepEqual(clearedMeeting.changes, { projectId: { old: "project-1", new: null } });
      assert.equal(meetingRecord(started)["projectId"], undefined);
      const assignedMeeting = await patchMeetingOperation(started.store, { meetingId: "meeting-1", projectId: "project-4" });
      assert.deepEqual(assignedMeeting.changes, { projectId: { old: null, new: "project-4" } });
      assert.equal(meetingRecord(started)["projectId"], "project-4");

      const activityBefore = activityCount(started);
      const unchanged = await patchMeetingOperation(started.store, { meetingId: "meeting-1", projectId: "project-4" });
      assert.deepEqual(unchanged.changes, {});
      assert.equal(activityCount(started), activityBefore);
    });
  });

  it("refuses missing, archived, padded, whitespace and cross-engagement projects for both families", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-3", true);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const transcriptsBefore = JSON.stringify(started.store.snapshot().transcripts ?? []);
      const projectCases: [string, RegExp][] = [
        ["project-99", /No project with id "project-99"/],
        ["project-3", /No project with id "project-3"/],
        ["   ", /Project must be a nonblank project id/],
        [" project-1 ", /No project with id " project-1 "/],
        ["project-2", /Project "project-2" does not belong to Engagement "engagement-1"/],
      ];
      for (const [projectId, reason] of projectCases) {
        await assert.rejects(
          patchWorkItemOperation(started.store, { itemId: "item-1", projectId }),
          reason,
          `item project ${JSON.stringify(projectId)}`,
        );
        await assert.rejects(
          patchMeetingOperation(started.store, { meetingId: "meeting-1", projectId }),
          reason,
          `meeting project ${JSON.stringify(projectId)}`,
        );
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
        assert.equal(committed(started), documentBefore);
        assert.equal(activityCount(started), activityBefore);
        assert.equal(JSON.stringify(started.store.snapshot().transcripts ?? []), transcriptsBefore);
      }
    });
  });

  it("refuses missing, padded and effectively archived targets for both families, keeping bytes and activity", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-1", true);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const itemCases: [Record<string, unknown>, RegExp][] = [
        [{ itemId: "item-99", title: "Nowhere" }, /Unknown work item item-99\./],
        [{ itemId: " item-1", title: "Padded" }, /Unknown work item  item-1\./],
        [{ itemId: "item-1", title: "Hidden" }, /Unknown work item item-1\./],
      ];
      for (const [args, reason] of itemCases) {
        await assert.rejects(patchWorkItemOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
        assert.equal(committed(started), documentBefore);
        assert.equal(activityCount(started), activityBefore);
      }
      const meetingCases: [Record<string, unknown>, RegExp][] = [
        [{ meetingId: "meeting-99", notes: "Revised" }, /Unknown meeting meeting-99\./],
        [{ meetingId: "meeting-1 ", notes: "Revised" }, /Unknown meeting meeting-1 \./],
        [{ meetingId: "meeting-1", notes: "Revised" }, /Unknown meeting meeting-1\./],
      ];
      for (const [args, reason] of meetingCases) {
        await assert.rejects(patchMeetingOperation(started.store, args), reason, JSON.stringify(args));
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
        assert.equal(committed(started), documentBefore);
        assert.equal(activityCount(started), activityBefore);
      }
    });
  });

  it("takes the captured old value and visibility from the queued snapshot when an earlier edit or archive is queued", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const first = patchWorkItemOperation(started.store, { itemId: "item-1", title: "First saved" });
      const second = patchWorkItemOperation(started.store, { itemId: "item-1", title: "Second saved" });
      const [firstResult, secondResult] = await Promise.all([first, second]);
      assert.deepEqual(firstResult.changes, { title: { old: "Pick a date", new: "First saved" } });
      assert.deepEqual(secondResult.changes, { title: { old: "First saved", new: "Second saved" } });

      const meetingFirst = patchMeetingOperation(started.store, { meetingId: "meeting-1", notes: "First note" });
      const meetingSecond = patchMeetingOperation(started.store, { meetingId: "meeting-1", notes: "Second note" });
      const [meetingOne, meetingTwo] = await Promise.all([meetingFirst, meetingSecond]);
      assert.deepEqual(meetingOne.changes, { notes: { old: "Keep agenda. Send draft.", new: "First note" } });
      assert.deepEqual(meetingTwo.changes, { notes: { old: "First note", new: "Second note" } });

      // An archive queued before a patch hides the target for that patch.
      const archive = started.store.setArchived("item", "item-1", true);
      const refused = patchWorkItemOperation(started.store, { itemId: "item-1", title: "Hidden by queue" });
      await archive;
      await assert.rejects(refused, /Unknown work item item-1\./);
    });
  });
});

describe("operations: patch_work_item and patch_meeting discovery", () => {
  it("advertises both tools with closed schemas, allowBlank strings and no choices", async () => {
    await withStoreClock(async (started) => {
      const listed = await started.client.listTools();
      type Property = { readonly type: string; readonly description: string; readonly allowBlank?: boolean; readonly choices?: unknown };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      const item = byName.get("patch_work_item");
      assert.ok(item !== undefined, "the catalogue advertises patch_work_item");
      const itemSchema = item.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(itemSchema.properties), ["itemId", "title", "kind", "state", "context", "projectId"]);
      assert.deepEqual([...itemSchema.required], ["itemId"]);
      assert.equal(itemSchema.additionalProperties, false);
      assert.equal(itemSchema.properties.itemId.allowBlank, undefined, "the id is checked for blankness");
      for (const key of ["title", "kind", "state", "context", "projectId"]) {
        assert.equal(itemSchema.properties[key].type, "string", `${key} is a string`);
        assert.equal(itemSchema.properties[key].choices, undefined, `${key} leaves choices to the store`);
        assert.ok(itemSchema.properties[key].description.length > 0, `${key} is described`);
      }
      // The bridge forwards only the property type and description, so the
      // catalogue's own allowBlank flag is read from the production table.
      const declaredItem = findOperation("patch_work_item");
      assert.ok(declaredItem !== undefined);
      for (const key of ["title", "kind", "state", "context", "projectId"]) {
        const property = declaredItem.inputSchema.properties[key] as {
          readonly allowBlank?: boolean;
          readonly choices?: readonly string[];
        };
        assert.equal(property.allowBlank, true, `${key} allows a blank value`);
        assert.equal(property.choices, undefined, `${key} declares no choices`);
      }
      const itemText = JSON.stringify(item);
      for (const word of [
        "get_engagement",
        "get_project",
        "create_work_item",
        "decision, question, blocker, commitment, waiting, follow_up",
        "open, closed",
        "Supply at least one field to change.",
        "Title is required",
        "Choose a valid kind",
        "Choose a valid state",
        "replaces the complete stored context",
        "read the work item first",
        "changes",
        "finishedOn",
        "Unknown work item",
        "No project with id",
      ]) {
        assert.ok(itemText.includes(word), `patch_work_item discovery names ${word}`);
      }

      const meeting = byName.get("patch_meeting");
      assert.ok(meeting !== undefined, "the catalogue advertises patch_meeting");
      const meetingSchema = meeting.inputSchema as unknown as Schema;
      assert.deepEqual(Object.keys(meetingSchema.properties), ["meetingId", "title", "date", "notes", "projectId"]);
      assert.deepEqual([...meetingSchema.required], ["meetingId"]);
      assert.equal(meetingSchema.additionalProperties, false);
      for (const key of ["title", "date", "notes", "projectId"]) {
        assert.equal(meetingSchema.properties[key].type, "string", `${key} is a string`);
        assert.equal(meetingSchema.properties[key].choices, undefined, `${key} leaves choices to the store`);
        assert.ok(meetingSchema.properties[key].description.length > 0, `${key} is described`);
      }
      const declaredMeeting = findOperation("patch_meeting");
      assert.ok(declaredMeeting !== undefined);
      for (const key of ["title", "date", "notes", "projectId"]) {
        const property = declaredMeeting.inputSchema.properties[key] as {
          readonly allowBlank?: boolean;
          readonly choices?: readonly string[];
        };
        assert.equal(property.allowBlank, true, `${key} allows a blank value`);
        assert.equal(property.choices, undefined, `${key} declares no choices`);
      }
      const meetingText = JSON.stringify(meeting);
      for (const word of [
        "get_meeting",
        "get_engagement",
        "get_project",
        "Supply at least one field to change.",
        "Title is required",
        "Enter a valid date for date",
        "replaces the complete stored notes",
        "read the meeting first",
        "cannot be cleared",
        "attach_transcript",
        "distinct",
        "changes",
        "Unknown meeting",
        "No project with id",
      ]) {
        assert.ok(meetingText.includes(word), `patch_meeting discovery names ${word}`);
      }
    });
  });
});

describe("operations: patch_work_item and patch_meeting MCP D1, D2 and D3", () => {
  it("D1: patches meeting notes, keeps the transcript, placement and other fields and shows the notes on the page", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const attached = await started.client.callTool({
        name: "attach_transcript",
        arguments: { meetingId: "meeting-1", text: "Rowan: keep agenda.\nAda: send the final copy." },
      });
      assert.notEqual(attached.isError, true, "the invented transcript attaches");
      const transcriptsAfterAttach = JSON.stringify(started.store.snapshot().transcripts ?? []);
      const sourceRowsAfterAttach = readRecord((await get(started.origin, "/meetings/meeting-1")).body).sourceRows().length;
      assert.ok(sourceRowsAfterAttach >= 1, "the transcript source is listed on the meeting page");

      const outcome = await started.client.callTool({
        name: "patch_meeting",
        arguments: { meetingId: "meeting-1", notes: "Keep agenda. Send final copy." },
      });
      assert.notEqual(outcome.isError, true);
      const result = obj(JSON.parse(singleText(outcome)));
      assert.deepEqual(result["changes"], { notes: { old: "Keep agenda. Send draft.", new: "Keep agenda. Send final copy." } });
      const meeting = obj(result["meeting"]);
      assert.equal(meeting["id"], "meeting-1");
      assert.equal(meeting["title"], "Pilot review");
      assert.equal(meeting["date"], "2026-12-22");
      assert.equal(meeting["notes"], "Keep agenda. Send final copy.");
      assert.equal(meeting["projectId"], "project-1");
      assert.deepEqual(meeting["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      const stored = meetingRecord(started);
      assert.equal(stored["title"], "Pilot review");
      assert.equal(stored["date"], "2026-12-22");
      assert.equal(stored["projectId"], "project-1");
      assert.equal(JSON.stringify(started.store.snapshot().transcripts ?? []), transcriptsAfterAttach);

      const page = await get(started.origin, "/meetings/meeting-1");
      assert.equal(page.status, 200);
      const reader = readRecord(page.body);
      assert.equal(reader.title(), "Pilot review");
      assert.equal(reader.section("Notes").text.replace(/^Notes\s*/, ""), "Keep agenda. Send final copy.");
      assert.equal(reader.sourceRows().length, sourceRowsAfterAttach, "the transcript source stays on the page");
    });
  });

  it("D2: refuses a blank work-item title, then retries and shows the new heading on the page", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const refusal = await callError(started, "patch_work_item", { itemId: "item-1", title: "   " });
      assert.equal(refusal, "Title is required");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(activityCount(started), activityBefore);

      const outcome = await started.client.callTool({
        name: "patch_work_item",
        arguments: { itemId: "item-1", title: "Choose launch day" },
      });
      assert.notEqual(outcome.isError, true);
      const result = obj(JSON.parse(singleText(outcome)));
      assert.deepEqual(result["changes"], { title: { old: "Pick a date", new: "Choose launch day" } });
      const item = obj(result["item"]);
      assert.equal(item["id"], "item-1");
      assert.equal(item["title"], "Choose launch day");
      assert.equal(item["kind"], "question");
      assert.equal(item["state"], "open");
      assert.equal(item["context"], "Ask Rowan");
      assert.equal(item["projectId"], "project-1");
      assert.equal(item["finishedOn"], undefined);
      assert.deepEqual(item["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      const stored = itemRecord(started);
      assert.equal(stored["title"], "Choose launch day");
      assert.equal(stored["kind"], "question");
      assert.equal(stored["context"], "Ask Rowan");

      const page = await get(started.origin, "/items/item-1");
      assert.equal(page.status, 200);
      assert.equal(readRecord(page.body).title(), "Choose launch day");
    });
  });

  it("D3: refuses a meeting under an archived project and an absent work item as tool errors, keeping bytes and activity", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-1", true);
      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);

      const meetingRefusal = await callError(started, "patch_meeting", { meetingId: "meeting-1", notes: "Revised" });
      assert.equal(meetingRefusal, "Unknown meeting meeting-1.");
      const itemRefusal = await callError(started, "patch_work_item", { itemId: "item-99", title: "Revised" });
      assert.equal(itemRefusal, "Unknown work item item-99.");
      assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore);
      assert.equal(committed(started), documentBefore);
      assert.equal(activityCount(started), activityBefore);
      assert.equal(meetingRecord(started)["notes"], "Keep agenda. Send draft.");
    });
  });
});

describe("operations: patch_work_item and patch_meeting through POST /api/ops", () => {
  it("answers 200 for a successful edit and 400 or 404 for every refusal envelope", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.setArchived("project", "project-3", true);
      const itemSuccess = await postJson(started.origin, {
        operation: "patch_work_item",
        arguments: { itemId: "item-1", title: "Choose launch day" },
      });
      assert.equal(itemSuccess.status, 200, itemSuccess.body);
      const itemResult = obj(obj(JSON.parse(itemSuccess.body))["result"]);
      assert.deepEqual(itemResult["changes"], { title: { old: "Pick a date", new: "Choose launch day" } });
      assert.equal(obj(itemResult["item"])["title"], "Choose launch day");

      const meetingSuccess = await postJson(started.origin, {
        operation: "patch_meeting",
        arguments: { meetingId: "meeting-1", notes: "Keep agenda. Send final copy." },
      });
      assert.equal(meetingSuccess.status, 200, meetingSuccess.body);
      const meetingResult = obj(obj(JSON.parse(meetingSuccess.body))["result"]);
      assert.deepEqual(meetingResult["changes"], {
        notes: { old: "Keep agenda. Send draft.", new: "Keep agenda. Send final copy." },
      });
      assert.equal(obj(meetingResult["meeting"])["notes"], "Keep agenda. Send final copy.");

      const snapshotBefore = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = activityCount(started);
      const itemRefusals: [Record<string, unknown>, number, string][] = [
        [{}, 400, "Missing argument: itemId."],
        [{ itemId: "" }, 400, "Argument itemId must not be blank."],
        [{ itemId: "   " }, 400, "Argument itemId must not be blank."],
        [{ itemId: 7 }, 400, "Argument itemId must be a string."],
        [{ itemId: "item-1", title: 5 }, 400, "Argument title must be a string."],
        [{ itemId: "item-1", archived: true }, 400, "Unknown argument: archived."],
        [{ itemId: "item-1", clientId: "client-2" }, 400, "Unknown argument: clientId."],
        [{ itemId: "item-1", engagementId: "engagement-2" }, 400, "Unknown argument: engagementId."],
        [{ itemId: "item-1", clearProject: true }, 400, "Unknown argument: clearProject."],
        [{ itemId: "item-1", finishedOn: "2026-12-18" }, 400, "Unknown argument: finishedOn."],
        [{ itemId: "item-1", transcript: "text" }, 400, "Unknown argument: transcript."],
        [{ itemId: "item-1" }, 400, "Supply at least one field to change."],
        [{ itemId: "item-1", title: "  " }, 400, "Title is required"],
        [{ itemId: "item-1", kind: "nope" }, 400, "Choose a valid kind"],
        [{ itemId: "item-1", state: "done" }, 400, "Choose a valid state"],
        [{ itemId: "item-1", projectId: "project-99" }, 400, 'No project with id "project-99"'],
        [{ itemId: "item-1", projectId: "   " }, 400, "Project must be a nonblank project id"],
        [{ itemId: "item-1", projectId: "project-3" }, 400, 'No project with id "project-3"'],
        [
          { itemId: "item-1", projectId: "project-2" },
          400,
          'Project "project-2" does not belong to Engagement "engagement-1"',
        ],
        [{ itemId: "item-9", title: "Nowhere" }, 404, "Unknown work item item-9."],
      ];
      for (const [args, status, error] of itemRefusals) {
        const reply = await postJson(started.origin, { operation: "patch_work_item", arguments: args });
        assert.equal(reply.status, status, `${JSON.stringify(args)} status`);
        assert.deepEqual(JSON.parse(reply.body), { error }, `${JSON.stringify(args)} body`);
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the bytes`);
        assert.equal(activityCount(started), activityBefore, `${JSON.stringify(args)} records no activity`);
      }

      const meetingRefusals: [Record<string, unknown>, number, string][] = [
        [{}, 400, "Missing argument: meetingId."],
        [{ meetingId: "" }, 400, "Argument meetingId must not be blank."],
        [{ meetingId: "   " }, 400, "Argument meetingId must not be blank."],
        [{ meetingId: 7 }, 400, "Argument meetingId must be a string."],
        [{ meetingId: "meeting-1", notes: 5 }, 400, "Argument notes must be a string."],
        [{ meetingId: "meeting-1", archived: true }, 400, "Unknown argument: archived."],
        [{ meetingId: "meeting-1", clientId: "client-2" }, 400, "Unknown argument: clientId."],
        [{ meetingId: "meeting-1", clearProject: true }, 400, "Unknown argument: clearProject."],
        [{ meetingId: "meeting-1", transcript: "text" }, 400, "Unknown argument: transcript."],
        [{ meetingId: "meeting-1" }, 400, "Supply at least one field to change."],
        [{ meetingId: "meeting-1", title: "   " }, 400, "Title is required"],
        [{ meetingId: "meeting-1", date: "" }, 400, "Enter a valid date for date"],
        [{ meetingId: "meeting-1", date: "2026-02-30" }, 400, "Enter a valid date for date"],
        [{ meetingId: "meeting-1", projectId: "project-99" }, 400, 'No project with id "project-99"'],
        [{ meetingId: "meeting-1", projectId: "project-3" }, 400, 'No project with id "project-3"'],
        [
          { meetingId: "meeting-1", projectId: "project-2" },
          400,
          'Project "project-2" does not belong to Engagement "engagement-1"',
        ],
        [{ meetingId: "meeting-9", notes: "Revised" }, 404, "Unknown meeting meeting-9."],
      ];
      for (const [args, status, error] of meetingRefusals) {
        const reply = await postJson(started.origin, { operation: "patch_meeting", arguments: args });
        assert.equal(reply.status, status, `${JSON.stringify(args)} status`);
        assert.deepEqual(JSON.parse(reply.body), { error }, `${JSON.stringify(args)} body`);
        assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, `${JSON.stringify(args)} keeps the snapshot`);
        assert.equal(committed(started), documentBefore, `${JSON.stringify(args)} keeps the bytes`);
        assert.equal(activityCount(started), activityBefore, `${JSON.stringify(args)} records no activity`);
      }

      // An ordinary oversized patch body keeps the 16,384-byte operation limit.
      const oversized = await postJson(started.origin, {
        operation: "patch_meeting",
        arguments: { meetingId: "meeting-1", notes: "x".repeat(17000) },
      });
      assert.equal(oversized.status, 413, "an oversized operation body is refused before dispatch");
      assert.equal(oversized.body, "The request body is too large.\n");
      const declared = findOperation("patch_meeting");
      assert.ok(declared !== undefined);
      for (const key of ["title", "date", "notes", "projectId"]) {
        const property = declared.inputSchema.properties[key] as {
          readonly type: string;
          readonly allowBlank?: boolean;
          readonly choices?: readonly string[];
        };
        assert.equal(property.type, "string");
        assert.equal(property.allowBlank, true);
        assert.equal(property.choices, undefined);
      }
    });
  });

  it("guards the pending replies and maps a failing store to a generic 500 through runOperation", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      const itemPending = runOperation(started.store, () => new Date(2026, 11, 21, 12), bytes("patch_work_item", {
        itemId: "item-1",
        state: "closed",
      }));
      assert.throws(() => Reflect.get(itemPending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(itemPending, "body"), "the body is guarded until the write settles");
      const itemSettled = await settle(itemPending);
      assert.equal(itemSettled.status, 200);
      const itemPayload = obj(obj(JSON.parse(itemSettled.body))["result"]);
      // The completion day is the store's own commit clock (2026-12-20 here).
      assert.deepEqual(itemPayload["changes"], {
        state: { old: "open", new: "closed" },
        finishedOn: { old: null, new: "2026-12-20" },
      });

      const meetingPending = runOperation(started.store, () => new Date(2026, 11, 21, 12), bytes("patch_meeting", {
        meetingId: "meeting-1",
        date: "2027-02-01",
      }));
      assert.throws(() => Reflect.get(meetingPending, "status"), "the meeting status is guarded too");
      const meetingSettled = await settle(meetingPending);
      assert.equal(meetingSettled.status, 200);
      const meetingPayload = obj(obj(JSON.parse(meetingSettled.body))["result"]);
      assert.deepEqual(meetingPayload["changes"], { date: { old: "2026-12-22", new: "2027-02-01" } });

      const failingStore = new Proxy(started.store, {
        get(target, prop, receiver) {
          if (prop === "updateItem" || prop === "updateMeeting") {
            return () => Promise.reject(new Error("boom at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      for (const [operation, args] of [
        ["patch_work_item", { itemId: "item-1", title: "T" }],
        ["patch_meeting", { meetingId: "meeting-1", title: "T" }],
      ] as const) {
        const failed = await settle(runOperation(failingStore, () => new Date(2026, 11, 21, 12), bytes(operation, args)));
        assert.equal(failed.status, 500);
        assert.deepEqual(JSON.parse(failed.body), { error: "An unexpected error occurred." });
        assert.equal(failed.body.includes("/tmp/secret"), false);
      }
    });
  });
});

describe("operations: each patch and rate handler reads one snapshot only after its single queued update", () => {
  const UPDATE_METHODS = ["updateTask", "updateItem", "updateMeeting", "updateClient", "updateEngagement"] as const;

  it("dispatches one update before one projection read, and neither on a pre-queue refusal", async () => {
    await withStoreClock(async (started) => {
      await seed(started.store);
      await started.store.createTask({
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Prepare outline",
      });
      const events: string[] = [];
      const real = started.store;
      // Forwarded methods are bound to the real store, so the store's own
      // internal callback snapshot bypasses this proxy and is never counted.
      const tracked = new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === "snapshot") {
            return () => {
              events.push("snapshot");
              return target.snapshot();
            };
          }
          if (typeof prop === "string" && (UPDATE_METHODS as readonly string[]).includes(prop)) {
            return (...args: unknown[]) => {
              events.push(`update:${prop}`);
              const method = (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop];
              return method.apply(target, args);
            };
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;

      const successful: [string, Record<string, unknown>, string][] = [
        ["patch_task", { taskId: "task-1", title: "Revised" }, "updateTask"],
        ["patch_work_item", { itemId: "item-1", title: "Revised" }, "updateItem"],
        ["patch_meeting", { meetingId: "meeting-1", notes: "Revised" }, "updateMeeting"],
        ["set_client_rate", { clientId: "client-1", hourlyRate: 100 }, "updateClient"],
        ["set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 120 }, "updateEngagement"],
      ];
      for (const [operation, args, method] of successful) {
        events.length = 0;
        const reply = await settle(runOperation(tracked, () => new Date(2026, 11, 20, 12), bytes(operation, args)));
        assert.equal(reply.status, 200, `${operation}: ${reply.body}`);
        assert.deepEqual(events, [`update:${method}`, "snapshot"], `${operation} queues one update then projects once`);
      }

      const empty: [string, Record<string, unknown>][] = [
        ["patch_task", { taskId: "task-1" }],
        ["patch_work_item", { itemId: "item-1" }],
        ["patch_meeting", { meetingId: "meeting-1" }],
        ["set_client_rate", { clientId: "client-1" }],
        ["set_engagement_rate", { engagementId: "engagement-1" }],
        ["set_client_rate", { clientId: "client-1", hourlyRate: 50, clearRate: true }],
        ["set_engagement_rate", { engagementId: "engagement-1", hourlyRate: 50, clearRate: true }],
      ];
      for (const [operation, args] of empty) {
        events.length = 0;
        const reply = await settle(runOperation(tracked, () => new Date(2026, 11, 20, 12), bytes(operation, args)));
        assert.equal(reply.status, 400, `${operation} ${JSON.stringify(args)}: ${reply.body}`);
        assert.deepEqual(events, [], `${operation} ${JSON.stringify(args)} neither queues nor reads a snapshot`);
      }

      const missing: [string, Record<string, unknown>, string][] = [
        ["patch_task", { taskId: "task-99", title: "T" }, "updateTask"],
        ["patch_work_item", { itemId: "item-99", title: "T" }, "updateItem"],
        ["patch_meeting", { meetingId: "meeting-99", notes: "T" }, "updateMeeting"],
        ["set_client_rate", { clientId: "client-99", hourlyRate: 50 }, "updateClient"],
        ["set_engagement_rate", { engagementId: "engagement-99", hourlyRate: 50 }, "updateEngagement"],
      ];
      for (const [operation, args, method] of missing) {
        events.length = 0;
        const reply = await settle(runOperation(tracked, () => new Date(2026, 11, 20, 12), bytes(operation, args)));
        assert.equal(reply.status, 404, `${operation}: ${reply.body}`);
        assert.deepEqual(events, [`update:${method}`], `${operation} refuses inside the queue with no projection read`);
      }
    });
  });
});
