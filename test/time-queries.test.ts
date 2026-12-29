/**
 * The snapshot time read model: shared filtering, archive exclusion, ordering,
 * client grouping, exact line-cent aggregation, weekly calendar selection and
 * the cross-date draft and confirmed unbilled billable lists.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ValidationError } from "../src/model.ts";
import type { Snapshot } from "../src/store.ts";
import { projectTimeEntry, type TimeEntry } from "../src/time-entries.ts";
import {
  listTimeEntries,
  selectTimeDrafts,
  selectTimeWeek,
  selectUnbilledBillable,
} from "../src/time-queries.ts";

/** Recursively freeze a synthetic value so a query cannot mutate it. */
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

/** A snapshot holding the supplied stored entries projected by the shared projection. */
function snapshotWith(
  entries: readonly TimeEntry[],
  settings = { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
): Snapshot {
  return {
    clients: [
      { id: "client-1", name: "North", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      { id: "client-2", name: "South", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      { id: "client-3", name: "North", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active" },
      { id: "engagement-2", clientId: "client-2", name: "Build", objectives: "", status: "active" },
      { id: "engagement-3", clientId: "client-3", name: "Retainer", objectives: "", status: "active" },
    ],
    projects: [
      { id: "project-1", engagementId: "engagement-1", name: "Workshop", objectives: "", status: "active" },
      { id: "project-2", engagementId: "engagement-1", name: "Support", objectives: "", status: "active" },
      { id: "project-3", engagementId: "engagement-2", name: "Migration", objectives: "", status: "active" },
    ],
    tasks: [],
    items: [],
    meetings: [],
    settings,
    timeEntries: entries.map((entry) => projectTimeEntry(entry)),
  };
}

/** The ids of a list result, in its returned order. */
function ids(rows: readonly { readonly id: string }[]): string[] {
  return rows.map((row) => row.id);
}

describe("time queries", () => {
  it("D1: unbilledOnly retains drafts in the entries and aggregates only confirmed work by client", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", minutes: 45, kind: "prep", rate: 100, state: "confirmed" }),
        stored({ id: "time-2", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", minutes: 60, kind: "prep", rate: 100, state: "draft" }),
        stored({ id: "time-3", clientId: "client-2", engagementId: "engagement-2", projectId: "project-3", minutes: 30, kind: "build", rate: 80, state: "confirmed" }),
      ]),
    );
    const result = listTimeEntries(snapshot, { unbilledOnly: true });
    assert.deepEqual(ids(result.entries), ["time-1", "time-2", "time-3"]);
    assert.equal(result.entries[0].hours, 0.75);
    assert.equal(result.entries[0].amount, 75);
    assert.equal(result.entries[1].minutes, 60);
    assert.equal(result.entries[1].hours, 1);
    assert.equal(result.entries[1].amount, 100);
    assert.equal(result.entries[2].hours, 0.5);
    assert.equal(result.entries[2].amount, 40);
    assert.deepEqual(result.byClient, [
      { clientId: "client-1", clientName: "North", minutes: 45, hours: 0.75, amount: 75, count: 1 },
      { clientId: "client-2", clientName: "South", minutes: 30, hours: 0.5, amount: 40, count: 1 },
    ]);
    assert.deepEqual(result.totals, { minutes: 75, hours: 1.25, amount: 115, count: 2 });
    const all = listTimeEntries(snapshot);
    assert.deepEqual(all.totals, { minutes: 135, hours: 2.25, amount: 215, count: 3 });
  });

  it("D2: applies project, type, state and inclusive date filters together in date then numeric id order", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", projectId: "project-1", date: "2026-12-19", minutes: 60 }),
        stored({ id: "time-2", projectId: "project-1", date: "2026-12-18", minutes: 60 }),
        stored({ id: "time-3", projectId: "project-1", date: "2026-12-14", minutes: 60 }),
        stored({ id: "time-4", projectId: "project-2", date: "2026-12-18", minutes: 60 }),
      ]),
    );
    const result = listTimeEntries(snapshot, {
      projectId: "project-1",
      type: "billable",
      state: "confirmed",
      from: "2026-12-14",
      to: "2026-12-18",
    });
    assert.deepEqual(ids(result.entries), ["time-3", "time-2"]);
    assert.deepEqual(ids(listTimeEntries(snapshot, { from: "2026-12-18", to: "2026-12-18" }).entries), ["time-2", "time-4"]);
    assert.deepEqual(ids(listTimeEntries(snapshot, { projectId: "project-2" }).entries), ["time-4"]);
    assert.deepEqual(
      ids(listTimeEntries(snapshot, { clientId: "" }).entries),
      ["time-3", "time-2", "time-4", "time-1"],
    );
  });

  it("D3: builds the Monday-to-Sunday week with confirmed hours, billable hours and the target", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", date: "2026-12-14", minutes: 90, type: "billable", invoiceNumber: "INV-1", state: "confirmed" }),
        stored({ id: "time-2", date: "2026-12-18", minutes: 30, type: "learning", rate: null, state: "confirmed" }),
        stored({ id: "time-3", date: "2026-12-15", minutes: 60, type: "billable", state: "draft" }),
      ]),
    );
    const week = selectTimeWeek(snapshot, "2026-12-18");
    assert.deepEqual(week.days.map((day) => day.date), [
      "2026-12-14",
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
    ]);
    assert.deepEqual(week.days.map((day) => day.hours), [1.5, 0, 0, 0, 0.5, 0, 0]);
    assert.deepEqual(week.days.map((day) => ids(day.entries)), [["time-1"], [], [], [], ["time-2"], [], []]);
    assert.equal(week.totalHours, 2);
    assert.equal(week.billableHours, 1.5);
    assert.equal(week.targetHours, 25);
    assert.deepEqual(ids(week.drafts.entries), ["time-3"]);
    assert.deepEqual(week.unbilled.entries, []);
    assert.deepEqual(week.unbilled.totals, { minutes: 0, hours: 0, amount: 0, count: 0 });
  });
});

describe("entry filtering, scope and ordering", () => {
  it("excludes entries hidden by their own archive flag or any archived ancestor", () => {
    const base = snapshotWith([
      stored({ id: "time-1", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1" }),
      stored({ id: "time-2", clientId: "client-2", engagementId: "engagement-2", projectId: "project-3" }),
    ]);
    assert.deepEqual(ids(listTimeEntries(base).entries), ["time-1", "time-2"]);
    const archivedProject: Snapshot = {
      ...base,
      projects: base.projects.map((p) => (p.id === "project-1" ? { ...p, archived: true } : p)),
    };
    assert.deepEqual(ids(listTimeEntries(archivedProject).entries), ["time-2"]);
    const archivedEngagement: Snapshot = {
      ...base,
      engagements: base.engagements.map((e) => (e.id === "engagement-2" ? { ...e, archived: true } : e)),
    };
    assert.deepEqual(ids(listTimeEntries(archivedEngagement).entries), ["time-1"]);
    const archivedClient: Snapshot = {
      ...base,
      clients: base.clients.map((c) => (c.id === "client-1" ? { ...c, archived: true } : c)),
    };
    assert.deepEqual(ids(listTimeEntries(archivedClient).entries), ["time-2"]);
  });

  it("resolves a projectless entry to a null project level and keeps project filters exact", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", clientId: "client-1", engagementId: "engagement-1" }),
        stored({ id: "time-2", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1" }),
      ]),
    );
    const all = listTimeEntries(snapshot);
    assert.equal(all.entries[0].projectId, undefined);
    assert.deepEqual(all.entries[0].scope, {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Retainer" },
      project: null,
    });
    assert.equal(all.entries[1].scope.project?.name, "Workshop");
    assert.deepEqual(ids(listTimeEntries(snapshot, { projectId: "project-1" }).entries), ["time-2"]);
    assert.deepEqual(
      ids(listTimeEntries(snapshot, { engagementId: "engagement-1", projectId: "" }).entries),
      ["time-1", "time-2"],
    );
  });

  it("groups same-named clients by their own id, in first-appearance order", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", clientId: "client-3", engagementId: "engagement-3", minutes: 60, rate: 50 }),
        stored({ id: "time-2", clientId: "client-1", engagementId: "engagement-1", minutes: 30, rate: 100 }),
        stored({ id: "time-3", clientId: "client-3", engagementId: "engagement-3", minutes: 30, rate: 50 }),
      ]),
    );
    const result = listTimeEntries(snapshot);
    assert.deepEqual(result.byClient, [
      { clientId: "client-3", clientName: "North", minutes: 90, hours: 1.5, amount: 75, count: 2 },
      { clientId: "client-1", clientName: "North", minutes: 30, hours: 0.5, amount: 50, count: 1 },
    ]);
    assert.equal(result.totals.amount, 125);
  });

  it("orders same-date entries by numeric id suffix and keeps the fresh array", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-10", date: "2026-12-18" }),
        stored({ id: "time-2", date: "2026-12-18" }),
        stored({ id: "time-9", date: "2026-12-17" }),
      ]),
    );
    const result = listTimeEntries(snapshot);
    assert.deepEqual(ids(result.entries), ["time-9", "time-2", "time-10"]);
    assert.notEqual(result.entries, snapshot.timeEntries);
    assert.notEqual(result.entries[0], snapshot.timeEntries?.[0]);
  });

  it("refuses invalid dates, reversed ranges, bad enums and nonboolean unbilledOnly", () => {
    const snapshot = deepFreeze(snapshotWith([stored({ id: "time-1" })]));
    assert.throws(() => listTimeEntries(snapshot, { from: "2026-02-30" }), ValidationError);
    assert.throws(() => listTimeEntries(snapshot, { to: "not-a-date" }), ValidationError);
    assert.throws(
      () => listTimeEntries(snapshot, { from: "2026-12-19", to: "2026-12-18" }),
      ValidationError,
    );
    assert.throws(() => listTimeEntries(snapshot, { type: "overtime" as never }), ValidationError);
    assert.throws(() => listTimeEntries(snapshot, { state: "submitted" as never }), ValidationError);
    assert.throws(
      () => listTimeEntries(snapshot, { unbilledOnly: "yes" as never }),
      ValidationError,
    );
    assert.throws(() => listTimeEntries(snapshot, { unbilledOnly: 1 as never }), ValidationError);
    assert.throws(() => selectTimeWeek(snapshot, "2026-13-01"), ValidationError);
  });

  it("refuses an empty from bound with its field-specific message while omission stays open", () => {
    const snapshot = deepFreeze(snapshotWith([stored({ id: "time-1" })]));
    for (const query of [
      () => listTimeEntries(snapshot, { from: "" }),
      () => selectUnbilledBillable(snapshot, { from: "" }),
    ]) {
      assert.throws(query, (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "from must be a YYYY-MM-DD date");
        return true;
      });
    }
    assert.deepEqual(ids(listTimeEntries(snapshot, { from: undefined }).entries), ["time-1"]);
  });

  it("refuses an empty to bound with its field-specific message while omission stays open", () => {
    const snapshot = deepFreeze(snapshotWith([stored({ id: "time-1" })]));
    for (const query of [
      () => listTimeEntries(snapshot, { to: "" }),
      () => selectUnbilledBillable(snapshot, { to: "" }),
    ]) {
      assert.throws(query, (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "to must be a YYYY-MM-DD date");
        return true;
      });
    }
    assert.deepEqual(ids(listTimeEntries(snapshot, { to: undefined }).entries), ["time-1"]);
  });
});

describe("aggregation over rates and rounding", () => {
  it("reports null amounts for a client group and overall totals when any contributing line is unpriced", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", clientId: "client-1", engagementId: "engagement-1", minutes: 60, rate: 100 }),
        stored({ id: "time-2", clientId: "client-2", engagementId: "engagement-2", minutes: 30, rate: null }),
        stored({ id: "time-3", clientId: "client-2", engagementId: "engagement-2", minutes: 30, rate: 80 }),
        stored({ id: "time-4", clientId: "client-3", engagementId: "engagement-3", minutes: 60, rate: 20, type: "admin_time" }),
      ]),
    );
    const result = listTimeEntries(snapshot);
    assert.deepEqual(result.byClient, [
      { clientId: "client-1", clientName: "North", minutes: 60, hours: 1, amount: 100, count: 1 },
      { clientId: "client-2", clientName: "South", minutes: 60, hours: 1, amount: null, count: 2 },
      { clientId: "client-3", clientName: "North", minutes: 60, hours: 1, amount: 20, count: 1 },
    ]);
    assert.deepEqual(result.totals, { minutes: 180, hours: 3, amount: null, count: 4 });
  });

  it("sums each priced line in integer cents and keeps the historical rounding terms", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", minutes: 10, rate: 100.29, roundingRule: "none", state: "confirmed" }),
        stored({ id: "time-2", minutes: 10, rate: 100.29, roundingRule: "none", state: "confirmed" }),
        stored({ id: "time-3", minutes: 40, rate: 50, roundingRule: "half_hour", state: "confirmed" }),
        stored({ id: "time-4", minutes: 70, rate: 20, roundingRule: "whole_hour", state: "confirmed" }),
      ]),
    );
    const result = listTimeEntries(snapshot);
    assert.equal(result.entries[0].amount, 16.72);
    assert.equal(result.entries[1].amount, 16.72);
    assert.equal(result.entries[1].hours, 10 / 60);
    assert.equal(result.entries[2].hours, 0.5);
    assert.equal(result.entries[2].amount, 25);
    assert.equal(result.entries[3].hours, 1);
    assert.equal(result.entries[3].amount, 20);
    assert.equal(result.totals.amount, 78.44);
    assert.equal(result.totals.count, 4);
  });

  it("adds a 10-cent and a 20-cent charge to exactly 0.3 dollars without floating-point drift", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", rate: 0.1 }),
        stored({ id: "time-2", rate: 0.2 }),
      ]),
    );
    const result = selectUnbilledBillable(snapshot, { from: "2026-12-14", to: "2026-12-18" });
    assert.deepEqual(
      result.entries.map((entry) => entry.amount),
      [0.1, 0.2],
    );
    assert.deepEqual(
      result.byClient.map((group) => group.clientId),
      ["client-1"],
    );
    assert.equal(result.byClient.length, 1);
    assert.deepEqual([result.byClient[0].amount, result.totals.amount], [0.3, 0.3]);
  });

  it("returns zero measures and no client groups for an empty ledger", () => {
    const empty = deepFreeze(snapshotWith([]));
    const result = listTimeEntries(empty);
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.byClient, []);
    assert.deepEqual(result.totals, { minutes: 0, hours: 0, amount: 0, count: 0 });
    const noLedger: Snapshot = {
      clients: [],
      engagements: [],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
    };
    assert.deepEqual(listTimeEntries(noLedger).totals, { minutes: 0, hours: 0, amount: 0, count: 0 });
    assert.equal(selectTimeWeek(noLedger, "2026-12-18").targetHours, 25);
  });

  it("selects only drafts newest first, with draft totals and an empty confirmed selection", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", date: "2026-12-10", state: "draft", minutes: 30, rate: 100 }),
        stored({ id: "time-2", date: "2026-12-12", state: "draft", minutes: 60, rate: null }),
      ]),
    );
    const drafts = selectTimeDrafts(snapshot);
    assert.deepEqual(ids(drafts.entries), ["time-2", "time-1"]);
    assert.deepEqual(drafts.totals, { minutes: 90, hours: 1.5, amount: null, count: 2 });
    const confirmed = listTimeEntries(snapshot, { state: "confirmed" });
    assert.deepEqual(confirmed.entries, []);
    assert.deepEqual(confirmed.totals, { minutes: 0, hours: 0, amount: 0, count: 0 });
  });
});

describe("weekly and cross-date selection", () => {
  it("crosses a year boundary with a custom target and keeps the reference day inside its week", () => {
    const snapshot = deepFreeze(
      snapshotWith(
        [
          stored({ id: "time-1", date: "2026-12-28", minutes: 60, type: "billable", state: "confirmed" }),
          stored({ id: "time-2", date: "2027-01-03", minutes: 60, type: "bd", state: "confirmed" }),
          stored({ id: "time-3", date: "2027-01-04", minutes: 60, type: "billable", state: "confirmed" }),
        ],
        { weekly_target_hours: 30, idle_prompt_minutes: 90, invoice_prefix: "" },
      ),
    );
    const week = selectTimeWeek(snapshot, "2026-12-31");
    assert.deepEqual(week.days.map((day) => day.date), [
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);
    assert.deepEqual(week.days.map((day) => day.hours), [1, 0, 0, 0, 0, 0, 1]);
    assert.equal(week.totalHours, 2);
    assert.equal(week.billableHours, 1);
    assert.equal(week.targetHours, 30);
    assert.deepEqual(
      selectTimeWeek(snapshot, "2027-01-01").days.map((day) => day.date),
      week.days.map((day) => day.date),
    );
  });

  it("keeps drafts and confirmed unbilled billable work cross-date and separate from the week days", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", date: "2026-12-01", minutes: 60, type: "billable", state: "draft" }),
        stored({ id: "time-2", date: "2026-12-20", minutes: 30, type: "billable", state: "draft" }),
        stored({ id: "time-3", date: "2026-11-30", minutes: 45, type: "billable", state: "confirmed", clientId: "client-2", engagementId: "engagement-2", rate: 80 }),
        stored({ id: "time-4", date: "2026-12-18", minutes: 60, type: "billable", state: "confirmed", invoiceNumber: "INV-7" }),
        stored({ id: "time-5", date: "2026-12-16", minutes: 30, type: "learning", state: "confirmed" }),
      ]),
    );
    const week = selectTimeWeek(snapshot, "2026-12-16");
    assert.deepEqual(week.days.map((day) => day.date), [
      "2026-12-14",
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
    ]);
    assert.deepEqual(ids(week.days[4].entries), ["time-4"]);
    assert.equal(week.totalHours, 1.5);
    assert.equal(week.billableHours, 1);
    assert.deepEqual(ids(week.drafts.entries), ["time-2", "time-1"]);
    const unbilled = selectUnbilledBillable(snapshot, { from: "2026-11-01", to: "2026-12-31" });
    assert.deepEqual(ids(unbilled.entries), ["time-3"]);
    assert.equal(unbilled.entries[0].invoiceNumber, "");
    assert.deepEqual(unbilled.byClient, [
      { clientId: "client-2", clientName: "South", minutes: 45, hours: 0.75, amount: 60, count: 1 },
    ]);
    assert.deepEqual(unbilled.totals, { minutes: 45, hours: 0.75, amount: 60, count: 1 });
    assert.deepEqual(ids(selectUnbilledBillable(snapshot).entries), ["time-3"]);
  });

  it("leaves a deeply frozen snapshot and its entries completely unchanged", () => {
    const snapshot = deepFreeze(
      snapshotWith([
        stored({ id: "time-1", date: "2026-12-14", minutes: 45, state: "confirmed" }),
        stored({ id: "time-2", date: "2026-12-18", minutes: 60, state: "draft", rate: null }),
      ]),
    );
    const before = structuredClone(snapshot);
    const list = listTimeEntries(snapshot);
    selectTimeDrafts(snapshot);
    selectUnbilledBillable(snapshot);
    selectTimeWeek(snapshot, "2026-12-18");
    assert.deepEqual(snapshot, before);
    assert.notEqual(list.entries[0], snapshot.timeEntries?.[0]);
    assert.ok(Object.isFrozen(snapshot.timeEntries?.[0]));
    assert.equal(snapshot.timeEntries?.[0].amount, 75);
  });
});
