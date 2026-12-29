/**
 * Invoice previews and exact memos: selection through the shared time query,
 * unpadded dates, whole and fractional dollars, stepped and `none` hours,
 * aggregate rounding, multiline client names, leading-zero suffixes and every
 * validation refusal. The preview is a pure read of the frozen snapshot.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import type { Snapshot } from "../src/store.ts";
import { projectTimeEntry, type TimeEntry } from "../src/time-entries.ts";
import { buildInvoiceMemo, selectInvoicePreview } from "../src/invoice-memo.ts";

/** Recursively freeze a synthetic value so a preview cannot mutate it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** One stored time entry with every field, overridden per case. */
function stored(overrides: Partial<TimeEntry> & { readonly id: string }): TimeEntry {
  return {
    date: "2026-12-18",
    clientId: "client-1",
    engagementId: "engagement-1",
    minutes: 60,
    kind: "build",
    type: "billable",
    rate: 100,
    roundingRule: "quarter_hour",
    description: "Work",
    invoiceNumber: "",
    state: "confirmed",
    source: "manual",
    ...overrides,
  };
}

function client(id: string, name: string) {
  return {
    id,
    name,
    background: "",
    contacts: "",
    stakeholders: "",
    requirements: "",
    objectives: "",
  };
}

function engagement(id: string, clientId: string, name = "Retainer") {
  return { id, clientId, name, objectives: "", status: "active" as const };
}

/** A frozen snapshot over the supplied entries and prefix. */
function snapshotWith(
  entries: readonly TimeEntry[],
  prefix = "DEMO",
  clients = [client("client-1", "North"), client("client-2", "South")],
): Snapshot {
  return deepFreeze({
    clients,
    engagements: [
      engagement("engagement-1", "client-1"),
      engagement("engagement-2", "client-2"),
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: prefix },
    timeEntries: entries.map((entry) => projectTimeEntry(entry)),
  });
}

const PERIOD = { from: "2026-12-14", to: "2026-12-18" };

const D1_MEMO = [
  "Invoice DEMO-12, period 12/14 to 12/18",
  "12/14 North: Plan, 0.75 hrs $100 $75",
  "12/15 South: Research, 1 hrs $80 $80",
  "12/18 North: Review, 0.5 hrs $100 $50",
  "North: 1.25 hrs $125",
  "South: 1 hrs $80",
  "Total: 2.25 hrs $205",
].join("\n");

/** The D1 selection: three eligible entries plus a draft, a billed and a learning entry. */
function d1Snapshot(): Snapshot {
  return snapshotWith([
    stored({
      id: "time-1",
      date: "2026-12-14",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 45,
      kind: "prep",
      rate: 100,
      description: "Plan",
    }),
    stored({
      id: "time-2",
      date: "2026-12-18",
      clientId: "client-1",
      engagementId: "engagement-1",
      minutes: 30,
      rate: 100,
      description: "Review",
    }),
    stored({
      id: "time-3",
      date: "2026-12-15",
      clientId: "client-2",
      engagementId: "engagement-2",
      minutes: 60,
      kind: "research",
      rate: 80,
      description: "Research",
    }),
    stored({ id: "time-4", date: "2026-12-15", clientId: "client-1", state: "draft" }),
    stored({ id: "time-5", date: "2026-12-16", clientId: "client-1", invoiceNumber: "OLD-9" }),
    stored({ id: "time-6", date: "2026-12-17", clientId: "client-1", type: "learning" }),
  ]);
}

describe("invoice previews and memos", () => {
  it("D1: builds the exact memo with one trailing-free LF and leaves every eligible number empty", () => {
    const snapshot = d1Snapshot();
    const before = JSON.stringify(snapshot);
    const preview = selectInvoicePreview(snapshot, { suffix: "12", ...PERIOD });
    assert.equal(preview.invoiceNumber, "DEMO-12");
    assert.equal(preview.memo, D1_MEMO);
    assert.equal(preview.memo.endsWith("\n"), false);
    assert.equal(Buffer.from(preview.memo, "utf8").length, Buffer.byteLength(D1_MEMO, "utf8"));
    assert.deepEqual(preview.timeEntryIds, ["time-1", "time-3", "time-2"]);
    assert.deepEqual(
      preview.entries.map((entry) => entry.id),
      ["time-1", "time-3", "time-2"],
    );
    assert.deepEqual(
      preview.byClient.map((group) => [group.clientId, group.hours, group.amount]),
      [
        ["client-1", 1.25, 125],
        ["client-2", 1, 80],
      ],
    );
    assert.deepEqual(
      [preview.totals.hours, preview.totals.amount, preview.totals.count],
      [2.25, 205, 3],
    );
    assert.equal(JSON.stringify(snapshot), before, "the preview leaves the snapshot unchanged");
    const eligible = snapshotWith([
      stored({ id: "time-1", date: "2026-12-14", minutes: 45, kind: "prep", description: "Plan" }),
    ]);
    const single = selectInvoicePreview(eligible, { suffix: "12", ...PERIOD });
    assert.equal(single.entries[0].invoiceNumber, "");
  });

  it("returns only the header and zero total for an empty period", () => {
    const snapshot = snapshotWith([
      stored({ id: "time-1", date: "2026-12-14", description: "Plan" }),
    ]);
    const preview = selectInvoicePreview(snapshot, {
      suffix: "01",
      from: "2027-01-04",
      to: "2027-01-08",
    });
    assert.equal(
      preview.memo,
      "Invoice DEMO-01, period 1/4 to 1/8\nTotal: 0 hrs $0",
    );
    assert.deepEqual(preview.timeEntryIds, []);
    assert.deepEqual(preview.byClient, []);
  });

  it("keeps the inclusive period bounds and orders by date then numeric id", () => {
    const snapshot = snapshotWith([
      stored({ id: "time-10", date: "2026-12-14", description: "Ten" }),
      stored({ id: "time-2", date: "2026-12-14", description: "Two" }),
      stored({ id: "time-1", date: "2026-12-13", description: "Before" }),
      stored({ id: "time-3", date: "2026-12-18", description: "Last" }),
      stored({ id: "time-4", date: "2026-12-19", description: "After" }),
    ]);
    const preview = selectInvoicePreview(snapshot, { suffix: "9", ...PERIOD });
    assert.deepEqual(preview.timeEntryIds, ["time-2", "time-10", "time-3"]);
    assert.equal(
      preview.memo.split("\n")[0],
      "Invoice DEMO-9, period 12/14 to 12/18",
    );
  });

  it("keeps separate clients with identical names apart and normalizes multiline names", () => {
    const snapshot = snapshotWith(
      [
        stored({
          id: "time-1",
          date: "2026-12-14",
          clientId: "client-1",
          engagementId: "engagement-1",
          description: "Plan",
        }),
        stored({
          id: "time-2",
          date: "2026-12-15",
          clientId: "client-2",
          engagementId: "engagement-2",
          description: "Research",
        }),
      ],
      "DEMO",
      [client("client-1", "North"), client("client-2", "North")],
    );
    const preview = selectInvoicePreview(snapshot, { suffix: "12", ...PERIOD });
    assert.deepEqual(
      preview.byClient.map((group) => group.clientId),
      ["client-1", "client-2"],
    );
    assert.equal(
      preview.memo,
      [
        "Invoice DEMO-12, period 12/14 to 12/18",
        "12/14 North: Plan, 1 hrs $100 $100",
        "12/15 North: Research, 1 hrs $100 $100",
        "North: 1 hrs $100",
        "North: 1 hrs $100",
        "Total: 2 hrs $200",
      ].join("\n"),
    );
    const multiline = snapshotWith(
      [stored({ id: "time-1", date: "2026-12-14", description: "Plan" })],
      "DEMO",
      [client("client-1", "North\nand East"), client("client-2", "South")],
    );
    const normalized = selectInvoicePreview(multiline, { suffix: "12", ...PERIOD });
    assert.equal(
      normalized.memo.split("\n")[1],
      "12/14 North and East: Plan, 1 hrs $100 $100",
    );
    assert.equal(normalized.memo.split("\n")[2], "North and East: 1 hrs $100");
    assert.equal(normalized.memo.split("\n")[3], "Total: 1 hrs $100");
  });

  it("formats fractional dollars, zero rates, stepped hours, none hours and aggregate rounding", () => {
    const snapshot = snapshotWith([
      stored({
        id: "time-1",
        date: "2026-12-14",
        minutes: 20,
        rate: 82.5,
        roundingRule: "none",
        description: "Fractional",
      }),
      stored({
        id: "time-2",
        date: "2026-12-14",
        minutes: 30,
        rate: 0,
        roundingRule: "half_hour",
        description: "Free",
      }),
      stored({
        id: "time-3",
        date: "2026-12-15",
        minutes: 45,
        rate: 100,
        roundingRule: "whole_hour",
        description: "Stepped",
      }),
    ]);
    const preview = selectInvoicePreview(snapshot, { suffix: "12", ...PERIOD });
    assert.equal(
      preview.memo,
      [
        "Invoice DEMO-12, period 12/14 to 12/18",
        "12/14 North: Fractional, 0.33 hrs $82.50 $27.50",
        "12/14 North: Free, 0.5 hrs $0 $0",
        "12/15 North: Stepped, 1 hrs $100 $100",
        "North: 1.83 hrs $127.50",
        "Total: 1.83 hrs $127.50",
      ].join("\n"),
    );
  });

  it("previews a 10-cent and a 20-cent invoice as exactly $0.30 in the memo and the numeric totals", () => {
    const snapshot = snapshotWith([
      stored({ id: "time-1", rate: 0.1 }),
      stored({ id: "time-2", rate: 0.2 }),
    ]);
    const preview = selectInvoicePreview(snapshot, { suffix: "12", ...PERIOD });
    assert.equal(preview.invoiceNumber, "DEMO-12");
    assert.deepEqual(preview.timeEntryIds, ["time-1", "time-2"]);
    assert.equal(preview.byClient.length, 1);
    assert.equal(preview.byClient[0].amount, 0.3);
    assert.equal(preview.totals.amount, 0.3);
    assert.deepEqual(preview.memo.split("\n").slice(-2), [
      "North: 2 hrs $0.30",
      "Total: 2 hrs $0.30",
    ]);
  });

  it("refuses invalid dates, a missing prefix and every unpriced eligible entry by id", () => {
    const snapshot = d1Snapshot();
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "12", from: "2026-12-31", to: "2026-12-01" }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "12", from: "2026-02-30", to: "2026-03-01" }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "12", from: "2026-12-01", to: "2026-13-01" }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "12", from: "14/12/2026", to: "2026-12-18" }),
      ValidationError,
    );
    assert.equal(
      buildInvoiceMemo(snapshot, { invoiceNumber: "12", ...PERIOD }),
      D1_MEMO,
    );
    assert.throws(
      () => buildInvoiceMemo(snapshot, { invoiceNumber: "", ...PERIOD }),
      ValidationError,
    );
    assert.throws(
      () => buildInvoiceMemo(snapshot, { invoiceNumber: "12", from: "2026-12-31", to: "2026-12-01" }),
      ValidationError,
    );
    const noPrefix = snapshotWith([], "");
    assert.throws(
      () => buildInvoiceMemo(noPrefix, { invoiceNumber: "12", ...PERIOD }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(noPrefix, { suffix: "12", ...PERIOD }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "  ", ...PERIOD }),
      ValidationError,
    );
    assert.throws(
      () => selectInvoicePreview(snapshot, { suffix: "a\nb", ...PERIOD }),
      ValidationError,
    );
    const unpriced = snapshotWith([
      stored({ id: "time-1", date: "2026-12-14", rate: null, description: "One" }),
      stored({ id: "time-2", date: "2026-12-15", rate: null, description: "Two" }),
      stored({ id: "time-3", date: "2026-12-16", description: "Priced" }),
    ]);
    assert.throws(
      () => selectInvoicePreview(unpriced, { suffix: "12", ...PERIOD }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.match(error.message, /time-1/);
        assert.match(error.message, /time-2/);
        assert.doesNotMatch(error.message, /time-3/);
        return true;
      },
    );
  });

  it("keeps leading zeros in the suffix and accepts the memo wrapper", () => {
    const snapshot = snapshotWith([
      stored({ id: "time-1", date: "2026-12-14", description: "Plan" }),
    ]);
    const preview = selectInvoicePreview(snapshot, { suffix: "007", ...PERIOD });
    assert.equal(preview.invoiceNumber, "DEMO-007");
    assert.equal(
      preview.memo,
      "Invoice DEMO-007, period 12/14 to 12/18\n12/14 North: Plan, 1 hrs $100 $100\nNorth: 1 hrs $100\nTotal: 1 hrs $100",
    );
    assert.equal(
      buildInvoiceMemo(snapshot, { invoiceNumber: "007", ...PERIOD }),
      preview.memo,
    );
  });
});
