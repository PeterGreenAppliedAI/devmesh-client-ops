/**
 * Atomic invoice stamping and clearing in the durable time ledger: whole-batch
 * validation inside one serialized commit, request-order results, the reviewed
 * selection guard and the edit lock across reopening.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError, ValidationError } from "../src/model.ts";
import { openStore, type Store } from "../src/store.ts";
import { selectInvoicePreview } from "../src/invoice-memo.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-invoice-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** One client, one engagement priced at $100 and one project under it. */
async function seeded(dir = tempDir()): Promise<{ readonly store: Store; readonly dir: string }> {
  const store = await openStore(dir);
  await store.createClient({ name: "North" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: "engagement-1", name: "Workshop" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO" });
  return { store, dir };
}

/** One confirmed billable entry for the seeded client. */
async function confirmed(
  store: Store,
  date: string,
  minutes: number,
  description: string,
): Promise<string> {
  const view = await store.createTimeEntry({
    projectId: "project-1",
    date,
    minutes,
    kind: "prep",
    description,
    state: "confirmed",
  });
  return view.id;
}

/** One draft entry, which a stamp must always refuse. */
async function draft(store: Store): Promise<string> {
  const view = await store.createTimeEntry({
    projectId: "project-1",
    date: "2026-12-14",
    minutes: 30,
    kind: "prep",
    description: "Draft",
  });
  return view.id;
}

describe("invoice stamping and clearing", () => {
  it("D2: refuses a draft in the batch and leaves the confirmed entry unbilled", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await draft(store);
      assert.equal(one, "time-1");
      assert.equal(two, "time-2");
      const before = store.snapshot();
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      await assert.rejects(
        store.setTimeEntriesInvoice([one, two], "DEMO-12"),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.match(error.message, /time-2/);
          return true;
        },
      );
      assert.deepEqual(store.snapshot(), before);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      assert.equal((store.snapshot().timeEntries ?? [])[0].invoiceNumber, "");
    } finally {
      await store.close();
    }
  });

  it("D2: refuses a conflicting invoice number and preserves both original numbers", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await confirmed(store, "2026-12-15", 30, "Review");
      const three = await confirmed(store, "2026-12-16", 60, "Research");
      await store.setTimeEntriesInvoice([three], "DEMO-11");
      const before = store.snapshot();
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      await assert.rejects(
        store.setTimeEntriesInvoice([one, two, three], "DEMO-12"),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.match(error.message, /time-3/);
          return true;
        },
      );
      assert.deepEqual(store.snapshot(), before);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      const stamped = await store.setTimeEntriesInvoice([one, three], "DEMO-11");
      assert.deepEqual(
        stamped.map((entry) => [entry.id, entry.invoiceNumber]),
        [
          ["time-1", "DEMO-11"],
          ["time-3", "DEMO-11"],
        ],
      );
      const numbers = (store.snapshot().timeEntries ?? []).map((entry) => entry.invoiceNumber);
      assert.deepEqual(numbers, ["DEMO-11", "", "DEMO-11"]);
    } finally {
      await store.close();
    }
  });

  it("D3: locks stamped entries after reopening until clearing one number", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await confirmed(store, "2026-12-15", 30, "Review");
      await store.setTimeEntriesInvoice([one, two], "DEMO-12");
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      const stamped = reopened.snapshot().timeEntries ?? [];
      assert.deepEqual(
        stamped.map((entry) => entry.invoiceNumber),
        ["DEMO-12", "DEMO-12"],
      );
      // Both entries are manual and inherited their $100 basis, so the reopened
      // projection marks them while the durable file keeps only the separate field.
      assert.equal(stamped[0].rate, 100);
      assert.equal(stamped[0].rateInherited, true);
      assert.equal(stamped[0].amount, 75, "45 minutes at $100 stays $75");
      assert.equal(stamped[1].rate, 100);
      assert.equal(stamped[1].rateInherited, true);
      assert.equal(stamped[1].amount, 50, "30 minutes at $100 stays $50");
      const raw = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        timeEntries: Record<string, unknown>[];
      };
      for (const entry of raw.timeEntries) {
        assert.equal("rate" in entry, false, "an inherited manual entry stores no rate");
        assert.equal(entry.inheritedRate, 100);
        assert.equal("rateInherited" in entry, false, "the view distinction is never stored");
      }
      await assert.rejects(
        reopened.updateTimeEntry("time-1", { description: "Changed" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.match(error.message, /cannot be edited/);
          return true;
        },
      );
      // Repricing the engagement never rewrites the stamped historical charge.
      await reopened.updateEngagement("engagement-1", { hourlyRate: 300 });
    } finally {
      await reopened.close();
    }
    const repriced = await openStore(dir);
    try {
      const before = repriced.snapshot().timeEntries ?? [];
      assert.equal(before[0].rate, 100, "the stamped entry keeps its historical rate");
      assert.equal(before[0].amount, 75, "the stamped entry keeps its historical charge");
      assert.equal(before[0].rateInherited, true);
      assert.equal(before[1].amount, 50);
      const cleared = await repriced.clearTimeEntryInvoice("time-1");
      assert.equal(cleared.invoiceNumber, "");
      assert.equal(cleared.id, "time-1");
      assert.equal(cleared.rate, 100, "clearing the invoice never reprices the entry");
      assert.equal(cleared.amount, 75);
      assert.equal(cleared.rateInherited, true, "the inherited distinction survives the clear");
      const rawAfterClear = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        timeEntries: Record<string, unknown>[];
      };
      assert.equal("rate" in rawAfterClear.timeEntries[0], false);
      assert.equal(rawAfterClear.timeEntries[0].inheritedRate, 100);
      assert.equal(rawAfterClear.timeEntries[0].invoiceNumber, "");
      const edited = await repriced.updateTimeEntry("time-1", { description: "Changed" });
      assert.equal(edited.description, "Changed");
      assert.equal(edited.invoiceNumber, "");
      assert.equal(edited.rate, 100, "an unrelated edit preserves the inherited basis");
      assert.equal(edited.amount, 75);
      assert.equal(edited.rateInherited, true);
      await assert.rejects(
        repriced.updateTimeEntry("time-2", { description: "Changed" }),
        ValidationError,
      );
      const after = repriced.snapshot().timeEntries ?? [];
      assert.deepEqual(
        after.map((entry) => entry.invoiceNumber),
        ["", "DEMO-12"],
      );
      assert.equal(after[1].description, "Review");
      assert.equal(after[1].amount, 50);
      const rawFinal = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        timeEntries: Record<string, unknown>[];
      };
      assert.equal("rate" in rawFinal.timeEntries[0], false);
      assert.equal(rawFinal.timeEntries[0].inheritedRate, 100);
      assert.equal("rateInherited" in rawFinal.timeEntries[0], false);
    } finally {
      await repriced.close();
    }
  });

  it("rejects malformed batches, hidden ids and missing ids without writing", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const before = store.snapshot();
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      for (const bad of [[], "time-1", [one, one], [""], [1]]) {
        await assert.rejects(store.setTimeEntriesInvoice(bad as never, "DEMO-12"), ValidationError);
      }
      for (const number of ["", "  ", "DEMO\n12", "a\r\nb"]) {
        await assert.rejects(store.setTimeEntriesInvoice([one], number), ValidationError);
      }
      await assert.rejects(store.setTimeEntriesInvoice(["time-99"], "DEMO-12"), MissingRecordError);
      assert.deepEqual(store.snapshot(), before);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
      await store.setArchived("client", "client-1", true);
      const archived = store.snapshot();
      const archivedBytes = readFileSync(storePath(dir), "utf8");
      await assert.rejects(store.setTimeEntriesInvoice([one], "DEMO-12"), MissingRecordError);
      await assert.rejects(store.clearTimeEntryInvoice(one), MissingRecordError);
      await assert.rejects(store.clearTimeEntryInvoice(""), ValidationError);
      assert.deepEqual(store.snapshot(), archived);
      assert.equal(readFileSync(storePath(dir), "utf8"), archivedBytes);
    } finally {
      await store.close();
    }
  });

  it("returns committed projections in request order and keeps the stored ledger order", async () => {
    const { store } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await confirmed(store, "2026-12-15", 30, "Review");
      const three = await confirmed(store, "2026-12-16", 60, "Research");
      const journalBefore = (store.snapshot().activity ?? []).length;
      const result = await store.setTimeEntriesInvoice([three, one], "DEMO-12");
      assert.deepEqual(
        result.map((entry) => entry.id),
        [three, one],
      );
      assert.equal(result[0].hours, 1);
      assert.equal(result[0].amount, 100);
      assert.equal(result[1].hours, 0.75);
      const stored = store.snapshot().timeEntries ?? [];
      assert.deepEqual(
        stored.map((entry) => entry.id),
        [one, two, three],
      );
      assert.deepEqual(
        stored.map((entry) => entry.invoiceNumber),
        ["DEMO-12", "", "DEMO-12"],
      );
      const repeated = await store.setTimeEntriesInvoice([one], "DEMO-12");
      assert.equal(repeated[0].invoiceNumber, "DEMO-12");
      const journalAfter = (store.snapshot().activity ?? []).length;
      assert.equal(journalAfter, journalBefore, "an invoice mutation records no event");
    } finally {
      await store.close();
    }
  });

  it("refuses a guarded stamp when an intervening edit or a changed selection breaks the preview", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await confirmed(store, "2026-12-18", 30, "Review");
      const source = store.snapshot();
      const preview = selectInvoicePreview(source, {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
      });
      const review = {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
        memo: preview.memo,
      };
      assert.deepEqual(preview.timeEntryIds, [one, two]);
      // An edit queued ahead of the stamp is seen inside the stamp's own turn.
      const edit = store.updateTimeEntry(two, { minutes: 60 });
      const stamp = store.setTimeEntriesInvoice([one, two], preview.invoiceNumber, review);
      await edit;
      await assert.rejects(stamp, (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "Time entries changed. Update the preview.");
        return true;
      });
      const after = store.snapshot().timeEntries ?? [];
      assert.deepEqual(
        after.map((entry) => entry.invoiceNumber),
        ["", ""],
      );
      // A changed selection refuses before anything is written.
      const before = store.snapshot();
      const bytesBefore = readFileSync(storePath(dir), "utf8");
      await assert.rejects(
        store.setTimeEntriesInvoice([one], preview.invoiceNumber, review),
        /Time entries changed\. Update the preview\./,
      );
      await assert.rejects(
        store.setTimeEntriesInvoice([one, two], "DEMO-12", { ...review, memo: "stale" }),
        /Time entries changed\. Update the preview\./,
      );
      assert.deepEqual(store.snapshot(), before);
      assert.equal(readFileSync(storePath(dir), "utf8"), bytesBefore);
    } finally {
      await store.close();
    }
  });

  it("refuses a guarded stamp when the prefix or an entry's rate is missing", async () => {
    const { store } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const preview = selectInvoicePreview(store.snapshot(), {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
      });
      const review = {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
        memo: preview.memo,
      };
      await store.updateTimeSettings({ invoice_prefix: "" });
      await assert.rejects(
        store.setTimeEntriesInvoice([one], preview.invoiceNumber, review),
        /Time entries changed\. Update the preview\./,
      );
      await store.updateTimeSettings({ invoice_prefix: "DEMO" });
      await store.updateTimeEntry(one, { rate: null });
      await assert.rejects(
        store.setTimeEntriesInvoice([one], preview.invoiceNumber, review),
        /Time entries changed\. Update the preview\./,
      );
      assert.equal((store.snapshot().timeEntries ?? [])[0].invoiceNumber, "");
    } finally {
      await store.close();
    }
  });

  it("stamps a reviewed selection and clears independently across reopen", async () => {
    const { store, dir } = await seeded();
    try {
      const one = await confirmed(store, "2026-12-14", 45, "Plan");
      const two = await confirmed(store, "2026-12-18", 30, "Review");
      const preview = selectInvoicePreview(store.snapshot(), {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
      });
      const review = {
        suffix: "12",
        from: "2026-12-14",
        to: "2026-12-18",
        memo: preview.memo,
      };
      const stamped = await store.setTimeEntriesInvoice(
        [one, two],
        preview.invoiceNumber,
        review,
      );
      assert.deepEqual(
        stamped.map((entry) => entry.invoiceNumber),
        ["DEMO-12", "DEMO-12"],
      );
      assert.equal(preview.memo.split("\n").length, 5);
    } finally {
      await store.close();
    }
    const reopened = await openStore(dir);
    try {
      const cleared = await reopened.clearTimeEntryInvoice("time-2");
      assert.equal(cleared.invoiceNumber, "");
      const entries = reopened.snapshot().timeEntries ?? [];
      assert.deepEqual(
        entries.map((entry) => [entry.id, entry.invoiceNumber]),
        [
          ["time-1", "DEMO-12"],
          ["time-2", ""],
        ],
      );
      const edited = await reopened.updateTimeEntry("time-2", { description: "Review again" });
      assert.equal(edited.description, "Review again");
      assert.equal(edited.invoiceNumber, "");
      await assert.rejects(
        reopened.updateTimeEntry("time-1", { description: "Locked" }),
        ValidationError,
      );
    } finally {
      await reopened.close();
    }
  });
});
