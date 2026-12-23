/**
 * The durable time ledger in schema 7: validated time entries, historical
 * pricing terms copied at creation, shared projection, partial edits, invoice
 * locking, timer provenance, corrupt stored records and atomic rollback.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError, ValidationError } from "../src/model.ts";
import { openStore, PersistenceError, type Store } from "../src/store.ts";
import { timeAmount, timeHours } from "../src/time-math.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-entries-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

/** One client, one engagement with terms, and one project under it. */
async function seeded(rate = 100, rule = "quarter_hour" as const): Promise<Store> {
  const store = await openStore(tempDir());
  await store.createClient({ name: "Acme" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    hourlyRate: rate,
    roundingRule: rule,
  });
  await store.createProject({ engagementId: "engagement-1", name: "Workshop" });
  return store;
}

/** A version-7 document holding one time entry, for reload checks. */
function documentWith(entry: Record<string, unknown>, extras: Record<string, unknown> = {}) {
  return {
    schemaVersion: 7,
    clients: [
      { id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" },
    ],
    projects: [{ id: "project-1", engagementId: "engagement-1", name: "Workshop", objectives: "", status: "planned" }],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [entry],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 2 },
    ...extras,
  };
}

function storedEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "time-1",
    date: "2026-12-18",
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    minutes: 50,
    kind: "prep",
    type: "billable",
    rate: 100,
    roundingRule: "quarter_hour",
    description: "Workshop preparation",
    invoiceNumber: "",
    state: "draft",
    source: "manual",
    ...overrides,
  };
}

/** The raw stored time entry at `index`, read back from `workspace.json`. */
function savedEntry(dir: string, index = 0): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
    timeEntries: Record<string, unknown>[];
  };
  return doc.timeEntries[index]!;
}

/** One stored manual record carrying the inherited basis instead of a rate. */
function inheritedStoredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { rate: _rate, ...rest } = storedEntry(overrides);
  return { ...rest, inheritedRate: 100, ...overrides };
}

describe("the durable time ledger", () => {
  it("D1: creates time-1 from project-1 alone with resolved IDs, 0.75 hours and $75", async () => {
    const store = await seeded();
    try {
      const before = (store.snapshot().activity ?? []).length;
      const view = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Workshop preparation",
      });
      assert.equal(view.id, "time-1");
      assert.equal(view.clientId, "client-1");
      assert.equal(view.engagementId, "engagement-1");
      assert.equal(view.projectId, "project-1");
      assert.equal(view.state, "draft");
      assert.equal(view.type, "billable");
      assert.equal(view.invoiceNumber, "");
      assert.equal(view.source, "manual");
      assert.equal(view.hours, 0.75);
      assert.equal(view.amount, 75);
      assert.equal(view.description, "Workshop preparation");
      assert.equal(view.rate, 100);
      assert.equal(view.roundingRule, "quarter_hour");
      assert.equal(
        (store.snapshot().activity ?? []).length,
        before,
        "a time entry records no activity event",
      );
      const snap = store.snapshot().timeEntries ?? [];
      assert.equal(snap.length, 1);
      assert.equal(snap[0].hours, 0.75);
      assert.equal(snap[0].amount, 75);
      assert.equal(Object.isFrozen(snap[0]), true);
      assert.equal(Object.isFrozen(snap), true);
    } finally {
      await store.close();
    }
  });

  it("D2: keeps copied terms on reload and applies an explicit $90 override to a new entry", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await opened.createClient({ name: "Acme" });
      await opened.createEngagement({
        clientId: "client-1",
        name: "Retainer",
        hourlyRate: 100,
        roundingRule: "quarter_hour",
      });
      await opened.createProject({ engagementId: "engagement-1", name: "Workshop" });
      await opened.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Workshop preparation",
      });
      await opened.updateEngagement("engagement-1", {
        hourlyRate: 120,
        roundingRule: "whole_hour",
      });
    } finally {
      await opened.close();
    }
    const store = await openStore(dir);
    try {
      const first = (store.snapshot().timeEntries ?? [])[0];
      assert.equal(first.hours, 0.75);
      assert.equal(first.amount, 75);
      const second = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-19",
        minutes: 50,
        kind: "prep",
        rate: 90,
      });
      assert.equal(second.id, "time-2");
      assert.equal(second.hours, 1);
      assert.equal(second.amount, 90);
      assert.equal(second.roundingRule, "whole_hour");
      const third = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-20",
        minutes: 50,
        kind: "prep",
      });
      assert.equal(third.rate, 120, "an omitted rate inherits the engagement rate");
    } finally {
      await store.close();
    }
  });

  it("D3: updates to 45 minutes confirmed and refuses an invalid calendar date", async () => {
    const store = await seeded();
    try {
      await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Workshop preparation",
      });
      const updated = await store.updateTimeEntry("time-1", { minutes: 45, state: "confirmed" });
      assert.equal(updated.minutes, 45);
      assert.equal(updated.state, "confirmed");
      assert.equal(updated.description, "Workshop preparation");
      assert.equal(updated.projectId, "project-1");
      assert.equal(updated.hours, 0.75);
      await assert.rejects(
        store.updateTimeEntry("time-1", { date: "2026-02-29" }),
        (error: unknown) =>
          error instanceof ValidationError && /real calendar date/.test((error as Error).message),
      );
      const stored = (store.snapshot().timeEntries ?? [])[0];
      assert.equal(stored.date, "2026-12-18");
    } finally {
      await store.close();
    }
  });

  it("reports placement ambiguity, missing, hidden and mismatch exactly as the resolver does", async () => {
    const store = await seeded();
    try {
      await store.createEngagement({ clientId: "client-1", name: "Support" });
      await assert.rejects(
        store.createTimeEntry({ clientId: "client-1", date: "2026-12-18", minutes: 30, kind: "admin" }),
        (error: unknown) =>
          error instanceof ValidationError &&
          /Choose an engagement for Acme \(client-1\)/.test((error as Error).message),
      );
      await assert.rejects(
        store.createTimeEntry({ clientId: "client-1", engagementId: "engagement-2", projectId: "project-1", date: "2026-12-18", minutes: 30, kind: "admin" }),
        (error: unknown) =>
          error instanceof ValidationError &&
          (error as Error).message === "The supplied parent IDs do not match.",
      );
      await assert.rejects(
        store.createTimeEntry({ projectId: "project-9", date: "2026-12-18", minutes: 30, kind: "admin" }),
        (error: unknown) => error instanceof MissingRecordError && /Unknown project project-9\./.test((error as Error).message),
      );
      await store.setArchived("project", "project-1", true);
      await assert.rejects(
        store.createTimeEntry({ projectId: "project-1", date: "2026-12-18", minutes: 30, kind: "admin" }),
        MissingRecordError,
      );
      await store.updateTimeEntry("time-1", { minutes: 30 }).catch(() => undefined);
      await assert.rejects(
        store.updateTimeEntry("time-1", { minutes: 30 }),
        MissingRecordError,
      );
    } finally {
      await store.close();
    }
  });

  it("rejects invalid minutes, descriptions, fields and an empty edit", async () => {
    const store = await seeded();
    try {
      const base = { projectId: "project-1", date: "2026-12-18", kind: "build" as const };
      await assert.rejects(store.createTimeEntry({ ...base, minutes: 0 }), ValidationError);
      await assert.rejects(store.createTimeEntry({ ...base, minutes: -5 }), ValidationError);
      await assert.rejects(store.createTimeEntry({ ...base, minutes: 1.5 }), ValidationError);
      await assert.rejects(
        store.createTimeEntry({ ...base, minutes: 30, description: "two\nlines" }),
        ValidationError,
      );
      await assert.rejects(
        store.createTimeEntry({ ...base, minutes: 30, state: "confirmed" }),
        ValidationError,
        "a confirmed entry needs nonblank text",
      );
      await assert.rejects(
        store.createTimeEntry({ ...base, minutes: 30, source: "timer" } as never),
        ValidationError,
        "an ordinary caller cannot forge timer provenance",
      );
      await assert.rejects(
        store.createTimeEntry({ ...base, minutes: 30, hours: 0.5 } as never),
        ValidationError,
        "calculated fields are refused",
      );
      const draft = await store.createTimeEntry({ ...base, minutes: 30, description: "  padded  " });
      assert.equal(draft.description, "padded");
      await assert.rejects(store.updateTimeEntry(draft.id, {}), ValidationError);
      await assert.rejects(
        store.updateTimeEntry(draft.id, { clientId: "client-1" } as never),
        ValidationError,
      );
      await assert.rejects(
        store.updateTimeEntry(draft.id, { minutes: 0 }),
        ValidationError,
      );
      await assert.rejects(
        store.updateTimeEntry(draft.id, { description: "a\r\nb" }),
        ValidationError,
      );
    } finally {
      await store.close();
    }
  });

  it("keeps a zero or unset rate and locks an invoiced entry against edits", async () => {
    const store = await seeded(0);
    try {
      const zero = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "admin",
      });
      assert.equal(zero.rate, 0);
      assert.equal(zero.amount, 0);
      const unset = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "admin",
        rate: null,
      });
      assert.equal(unset.rate, null);
      assert.equal(unset.amount, null);
      const cleared = await store.updateTimeEntry(zero.id, { rate: null });
      assert.equal(cleared.rate, null);
      const kept = await store.updateTimeEntry(zero.id, { minutes: 60 });
      assert.equal(kept.rate, null, "an omitted rate preserves the stored one");
    } finally {
      await store.close();
    }
    const dir = tempDir();
    const doc = documentWith(storedEntry({ invoiceNumber: "INV-1" }));
    writeFileSync(storePath(dir), JSON.stringify(doc), "utf8");
    const reopened = await openStore(dir);
    try {
      await assert.rejects(
        reopened.updateTimeEntry("time-1", { minutes: 30 }),
        ValidationError,
      );
      assert.equal((reopened.snapshot().timeEntries ?? [])[0].minutes, 50);
    } finally {
      await reopened.close();
    }
  });

  it("D1: an omitted manual rate stores inheritedRate and keeps its historical charge across repricing", async () => {
    for (const state of ["confirmed", "draft"] as const) {
      const dir = tempDir();
      const opened = await openStore(dir);
      try {
        await opened.createClient({ name: "Aster" });
        await opened.createEngagement({
          clientId: "client-1",
          name: "Annual Advisory Retainer",
          hourlyRate: 200,
          roundingRule: "quarter_hour",
        });
        const created = await opened.createTimeEntry({
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: 30,
          kind: "meeting",
          description: "Quarterly review",
          state,
        });
        assert.equal(created.id, "time-1");
        assert.equal(created.state, state);
        assert.equal(created.rate, 200);
        assert.equal(created.rateInherited, true);
        assert.equal(created.hours, 0.5);
        assert.equal(created.amount, 100);
        assert.equal(created.roundingRule, "quarter_hour");
        const raw = savedEntry(dir);
        assert.equal("rate" in raw, false, `${state} stores no explicit rate`);
        assert.equal(raw.inheritedRate, 200);
        assert.equal(raw.roundingRule, "quarter_hour");
        assert.equal("rateInherited" in raw, false, "the view distinction is never stored");
        assert.equal("hours" in raw, false);
        assert.equal("amount" in raw, false);
      } finally {
        await opened.close();
      }
      const reopened = await openStore(dir);
      try {
        const view = (reopened.snapshot().timeEntries ?? [])[0];
        assert.equal(view.state, state);
        assert.equal(view.rate, 200);
        assert.equal(view.rateInherited, true);
        assert.equal(view.hours, 0.5);
        assert.equal(view.amount, 100);
        await reopened.updateEngagement("engagement-1", { hourlyRate: 240 });
      } finally {
        await reopened.close();
      }
      const repriced = await openStore(dir);
      try {
        const view = (repriced.snapshot().timeEntries ?? [])[0];
        assert.equal(view.rate, 200, "repricing the engagement leaves the historical rate alone");
        assert.equal(view.amount, 100, "the saved charge stays at $100");
        assert.equal(view.rateInherited, true);
        assert.equal(savedEntry(dir).inheritedRate, 200);
        const edited = await repriced.updateTimeEntry("time-1", { minutes: 60 });
        assert.equal(edited.rate, 200, "an unrelated partial edit keeps the inherited basis");
        assert.equal(edited.rateInherited, true);
        assert.equal(edited.amount, 200);
        assert.equal(savedEntry(dir).inheritedRate, 200);
        assert.equal("rate" in savedEntry(dir), false);
      } finally {
        await repriced.close();
      }
    }
  });

  it("D2: an explicit override stores rate and the inheritance command restores the engagement basis", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await opened.createClient({ name: "Aster" });
      await opened.createEngagement({
        clientId: "client-1",
        name: "Spring Planning Review",
        hourlyRate: 100,
        roundingRule: "quarter_hour",
      });
      const created = await opened.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "prep",
        description: "Plan the review",
        rate: 80,
      });
      assert.equal(created.rate, 80);
      assert.equal(created.amount, 40);
      assert.equal("rateInherited" in created, false, "an explicit override is not inherited");
      assert.equal(savedEntry(dir).rate, 80);
      assert.equal("inheritedRate" in savedEntry(dir), false);
    } finally {
      await opened.close();
    }
    const reopened = await openStore(dir);
    try {
      assert.equal((reopened.snapshot().timeEntries ?? [])[0].rate, 80);
      const edited = await reopened.updateTimeEntry("time-1", { rate: 100 });
      assert.equal(edited.rate, 100);
      assert.equal("rateInherited" in edited, false, "an equal-price override stays explicit");
      assert.equal(savedEntry(dir).rate, 100);
      assert.equal("inheritedRate" in savedEntry(dir), false);
    } finally {
      await reopened.close();
    }
    const inherited = await openStore(dir);
    try {
      const view = (inherited.snapshot().timeEntries ?? [])[0];
      assert.equal(view.rate, 100);
      assert.equal(view.amount, 50);
      assert.equal(view.rateInherited, undefined);
      await inherited.updateEngagement("engagement-1", { hourlyRate: 120, roundingRule: "whole_hour" });
      const command = await inherited.updateTimeEntry("time-1", { inheritRate: true });
      assert.equal(command.rateInherited, true);
      assert.equal(command.rate, 120, "the command takes the engagement's current rate");
      assert.equal(command.roundingRule, "quarter_hour", "the stored rounding rule is kept");
      assert.equal(command.amount, 60);
      assert.equal("rate" in savedEntry(dir), false, "the explicit rate property is removed");
      assert.equal(savedEntry(dir).inheritedRate, 120);
      assert.equal(savedEntry(dir).roundingRule, "quarter_hour");
    } finally {
      await inherited.close();
    }
    const reinstated = await openStore(dir);
    try {
      const inherited = (reinstated.snapshot().timeEntries ?? [])[0];
      assert.equal(inherited.rate, 120, "the inherited basis survives reopening");
      assert.equal(inherited.rateInherited, true);
      assert.equal(inherited.amount, 60);
      assert.equal(inherited.roundingRule, "quarter_hour");
      // An explicit removal of an override gone back to the engagement's own
      // price, and one restoring the original $80 override, both keep the shape.
      const unpriced = await reinstated.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-19",
        minutes: 30,
        kind: "meeting",
        description: "Inherited then overridden",
      });
      assert.equal(unpriced.rate, 120);
      assert.equal(unpriced.rateInherited, true);
      // Repeating the recorded inherited number keeps that basis; a different
      // explicit price replaces it.
      const repeated = await reinstated.updateTimeEntry("time-2", { rate: 120 });
      assert.equal(repeated.rateInherited, true, "a repeated recorded number keeps the inherited basis");
      assert.equal(repeated.rate, 120);
      assert.equal(savedEntry(dir, 1).inheritedRate, 120);
      assert.equal("rate" in savedEntry(dir, 1), false);
      const overridden = await reinstated.updateTimeEntry("time-2", { rate: 100 });
      assert.equal(overridden.rateInherited, undefined, "an explicit value replaces the inherited basis");
      assert.equal(overridden.rate, 100);
      assert.equal(savedEntry(dir, 1).rate, 100);
      assert.equal("inheritedRate" in savedEntry(dir, 1), false);
      await reinstated.updateEngagement("engagement-1", { hourlyRate: 90 });
      const back = await reinstated.updateTimeEntry("time-2", { inheritRate: true });
      assert.equal(back.rate, 90, "inheriting again takes the engagement's then-current rate");
      assert.equal(back.rateInherited, true);
      assert.equal("rate" in savedEntry(dir, 1), false);
      assert.equal(savedEntry(dir, 1).inheritedRate, 90);
    } finally {
      await reinstated.close();
    }
  });

  it("D3: an inherited entry under an unset rate stays unpriced and an explicit zero stores rate 0", async () => {
    const dir = tempDir();
    const opened = await openStore(dir);
    try {
      await opened.createClient({ name: "Aster" });
      await opened.createEngagement({ clientId: "client-1", name: "Unpriced Retainer" });
      await opened.createProject({ engagementId: "engagement-1", name: "Workshop" });
      const created = await opened.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "prep",
        description: "Unpriced work",
      });
      assert.equal(created.rate, null);
      assert.equal(created.rateInherited, true);
      assert.equal(created.amount, null);
      assert.equal("rate" in savedEntry(dir), false);
      assert.equal(savedEntry(dir).inheritedRate, null);
    } finally {
      await opened.close();
    }
    const reopened = await openStore(dir);
    try {
      const view = (reopened.snapshot().timeEntries ?? [])[0];
      assert.equal(view.rate, null);
      assert.equal(view.rateInherited, true);
      assert.equal(view.amount, null);
      assert.equal(view.hours, 0.5);
      const zero = await reopened.updateTimeEntry("time-1", { rate: 0 });
      assert.equal(zero.rate, 0);
      assert.equal(zero.amount, 0);
      assert.equal("rateInherited" in zero, false);
      assert.equal(savedEntry(dir).rate, 0);
      assert.equal("inheritedRate" in savedEntry(dir), false);
    } finally {
      await reopened.close();
    }
    const final = await openStore(dir);
    try {
      const view = (final.snapshot().timeEntries ?? [])[0];
      assert.equal(view.rate, 0);
      assert.equal(view.amount, 0);
      assert.equal(view.rateInherited, undefined);
      const cleared = await final.updateTimeEntry("time-1", { rate: null });
      assert.equal(cleared.rate, null);
      assert.equal(cleared.amount, null);
      assert.equal(savedEntry(dir).rate, null);
      assert.equal("inheritedRate" in savedEntry(dir), false);
    } finally {
      await final.close();
    }
  });

  it("keeps timer provenance on the trusted path only", async () => {
    const dir = tempDir();
    const doc = documentWith(
      storedEntry({
        source: "timer",
        startedAt: "2026-12-18T12:00:00.000Z",
        endedAt: "2026-12-18T12:45:00.000Z",
      }),
    );
    writeFileSync(storePath(dir), JSON.stringify(doc), "utf8");
    const store = await openStore(dir);
    try {
      const timer = (store.snapshot().timeEntries ?? [])[0];
      assert.equal(timer.source, "timer");
      assert.equal(timer.startedAt, "2026-12-18T12:00:00.000Z");
      assert.equal(timer.endedAt, "2026-12-18T12:45:00.000Z");
      const edited = await store.updateTimeEntry("time-1", { minutes: 60 });
      assert.equal(edited.source, "timer");
      assert.equal(edited.startedAt, "2026-12-18T12:00:00.000Z");
    } finally {
      await store.close();
    }
    for (const bad of [
      storedEntry({ source: "timer" }),
      storedEntry({ startedAt: "2026-12-18T12:00:00.000Z" }),
      storedEntry({ source: "timer", startedAt: "2026-12-18 12:00:00", endedAt: "2026-12-18T12:45:00.000Z" }),
      storedEntry({ source: "timer", startedAt: "2026-12-18T12:00:00.000Z", endedAt: "2026-12-18T11:45:00.000Z" }),
      storedEntry({ source: "manual", startedAt: "2026-12-18T12:00:00.000Z" }),
    ]) {
      const badDir = tempDir();
      writeFileSync(storePath(badDir), JSON.stringify(documentWith(bad)), "utf8");
      await assert.rejects(openStore(badDir), PersistenceError);
    }
  });

  it("reads legacy rate-only records including nulls and refuses conflicting or inherited shapes", async () => {
    for (const rate of [100, null]) {
      const dir = tempDir();
      const doc = JSON.stringify(documentWith(storedEntry({ rate })));
      writeFileSync(storePath(dir), doc, "utf8");
      const store = await openStore(dir);
      try {
        const view = (store.snapshot().timeEntries ?? [])[0];
        assert.equal(view.rate, rate, "a legacy rate-only record keeps its own meaning");
        assert.equal(view.rateInherited, undefined);
        assert.equal(view.amount, rate === null ? null : 75);
        assert.equal(readFileSync(storePath(dir), "utf8"), doc, "opening rewrites nothing");
      } finally {
        await store.close();
      }
    }
    const inheritedDir = tempDir();
    const inheritedDoc = JSON.stringify(
      documentWith(inheritedStoredEntry({ inheritedRate: null })),
    );
    writeFileSync(storePath(inheritedDir), inheritedDoc, "utf8");
    const inherited = await openStore(inheritedDir);
    try {
      const view = (inherited.snapshot().timeEntries ?? [])[0];
      assert.equal(view.rate, null);
      assert.equal(view.rateInherited, true);
      assert.equal(view.amount, null);
      assert.equal(readFileSync(storePath(inheritedDir), "utf8"), inheritedDoc, "opening rewrites nothing");
    } finally {
      await inherited.close();
    }
    const { rate: _dropped, ...noBilling } = storedEntry();
    for (const entry of [
      storedEntry({ inheritedRate: 100 }),
      inheritedStoredEntry({ inheritedRate: -1 }),
      inheritedStoredEntry({ inheritedRate: 1.234 }),
      inheritedStoredEntry({ inheritedRate: "100" }),
      inheritedStoredEntry({ inheritedRate: true }),
      inheritedStoredEntry({ source: "assistant" }),
      inheritedStoredEntry({
        source: "timer",
        startedAt: "2026-12-18T12:00:00.000Z",
        endedAt: "2026-12-18T12:45:00.000Z",
      }),
      noBilling,
    ]) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(documentWith(entry)), "utf8");
      await assert.rejects(openStore(dir), PersistenceError, JSON.stringify(entry));
    }
  });

  it("refuses invalid inheritance commands, conflicts and non-manual inheritance without writing", async () => {
    const store = await seeded();
    try {
      await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "prep",
        description: "Manual",
      });
      await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "prep",
        description: "Assistant",
        source: "assistant",
      });
      assert.equal("rateInherited" in (await store.updateTimeEntry("time-1", { inheritRate: true })), true);
      const before = JSON.stringify(store.snapshot());
      for (const bad of [
        { inheritRate: false },
        { inheritRate: "true" },
        { inheritRate: 1 },
        { inheritRate: null },
        { inheritRate: true, rate: 0 },
        { inheritRate: true, rate: null },
        { inheritRate: true, rate: 80 },
      ]) {
        await assert.rejects(store.updateTimeEntry("time-1", bad as never), ValidationError);
      }
      await assert.rejects(
        store.updateTimeEntry("time-2", { inheritRate: true }),
        (error: unknown) =>
          error instanceof ValidationError && /manual/.test((error as Error).message),
      );
      assert.equal(JSON.stringify(store.snapshot()), before, "every refusal leaves the snapshot unchanged");
    } finally {
      await store.close();
    }
  });

  it("guards timer-end corrections against the inheritance command and the invoice lock", async () => {
    const dir = tempDir();
    const doc = documentWith(
      storedEntry({
        state: "draft",
        source: "timer",
        startedAt: "2026-12-18T12:00:00.000Z",
        endedAt: "2026-12-18T12:45:00.000Z",
      }),
    );
    writeFileSync(storePath(dir), JSON.stringify(doc), "utf8");
    const store = await openStore(dir);
    try {
      const before = JSON.stringify(store.snapshot());
      await assert.rejects(
        store.correctTimerEntryEnd("time-1", "2026-12-18T12:30:00.000Z", {
          inheritRate: true,
        } as never),
        ValidationError,
      );
      await assert.rejects(
        store.updateTimeEntry("time-1", { inheritRate: true }),
        ValidationError,
      );
      assert.equal(JSON.stringify(store.snapshot()), before);
    } finally {
      await store.close();
    }
    const lockedDir = tempDir();
    writeFileSync(
      storePath(lockedDir),
      JSON.stringify(documentWith(inheritedStoredEntry({ invoiceNumber: "INV-1" }))),
      "utf8",
    );
    const locked = await openStore(lockedDir);
    try {
      await assert.rejects(locked.updateTimeEntry("time-1", { inheritRate: true }), ValidationError);
      assert.equal(savedEntry(lockedDir).inheritedRate, 100);
      assert.equal("rate" in savedEntry(lockedDir), false);
    } finally {
      await locked.close();
    }
  });

  it("refuses corrupt stored records, ids and counters on open", async () => {
    const badRecords: Record<string, unknown>[] = [
      storedEntry({ id: "entry-1" }),
      storedEntry({ id: "time-0" }),
      storedEntry({ minutes: 0 }),
      storedEntry({ minutes: 2.5 }),
      storedEntry({ date: "2026-02-29" }),
      storedEntry({ kind: "unknown" }),
      storedEntry({ type: "free" }),
      storedEntry({ state: "open" }),
      storedEntry({ source: "robot" }),
      storedEntry({ rate: -1 }),
      storedEntry({ rate: 1.234 }),
      storedEntry({ rate: "100" }),
      storedEntry({ roundingRule: "day" }),
      storedEntry({ description: "a\nb" }),
      storedEntry({ description: " padded " }),
      storedEntry({ state: "confirmed", description: "   " }),
      storedEntry({ hours: 0.75 }),
      storedEntry({ amount: 75 }),
      storedEntry({ clientId: "client-9" }),
      storedEntry({ engagementId: "engagement-9" }),
      storedEntry({ projectId: "project-9" }),
      storedEntry({ extra: true }),
      storedEntry({ invoiceNumber: 5 }),
    ];
    for (const entry of badRecords) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(documentWith(entry)), "utf8");
      await assert.rejects(openStore(dir), PersistenceError, JSON.stringify(entry));
    }
    const duplicate = documentWith(storedEntry(), {
      timeEntries: [storedEntry(), storedEntry()],
    });
    const dupDir = tempDir();
    writeFileSync(storePath(dupDir), JSON.stringify(duplicate), "utf8");
    await assert.rejects(openStore(dupDir), PersistenceError);

    const counterCases: Record<string, unknown>[] = [
      { nextIds: { clients: 2, engagements: 2, projects: 2 } },
      { nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 1 } },
      { nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 0 } },
      { nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: Number.MAX_SAFE_INTEGER } },
    ];
    for (const extras of counterCases) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(documentWith(storedEntry(), extras)), "utf8");
      await assert.rejects(openStore(dir), PersistenceError);
    }
    // An empty ledger may omit its counter entirely.
    const emptyDir = tempDir();
    writeFileSync(
      storePath(emptyDir),
      JSON.stringify(
        documentWith(storedEntry(), {
          timeEntries: [],
          nextIds: { clients: 2, engagements: 2, projects: 2 },
        }),
      ),
      "utf8",
    );
    const empty = await openStore(emptyDir);
    try {
      const created = await empty.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 15,
        kind: "admin",
      });
      assert.equal(created.id, "time-1");
    } finally {
      await empty.close();
    }
  });

  it("refuses time fields and counters in legacy documents and opens them empty", async () => {
    const legacyBase = {
      schemaVersion: 6,
      clients: [
        { id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active" },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      transcripts: [],
      activity: [],
      nextActivityId: 1,
      nextIds: { clients: 2, engagements: 2 },
    };
    const rejected = [
      { ...legacyBase, timeEntries: [] },
      { ...legacyBase, runningTimer: null },
      { ...legacyBase, nextIds: { ...legacyBase.nextIds, timeEntries: 1 } },
    ];
    for (const doc of rejected) {
      const dir = tempDir();
      writeFileSync(storePath(dir), JSON.stringify(doc), "utf8");
      await assert.rejects(openStore(dir), PersistenceError);
    }
    const dir = tempDir();
    const original = JSON.stringify(legacyBase);
    writeFileSync(storePath(dir), original, "utf8");
    const store = await openStore(dir);
    try {
      assert.deepEqual(store.snapshot().timeEntries, []);
      assert.equal(readFileSync(storePath(dir), "utf8"), original, "opening rewrites nothing");
    } finally {
      await store.close();
    }
  });

  it("publishes independent frozen snapshots and persists no calculated fields", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    try {
      await store.createClient({ name: "Acme" });
      await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
      await store.createProject({ engagementId: "engagement-1", name: "Workshop" });
      const created = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-18",
        minutes: 50,
        kind: "prep",
        description: "Workshop preparation",
      });
      const override = await store.createTimeEntry({
        projectId: "project-1",
        date: "2026-12-19",
        minutes: 30,
        kind: "prep",
        description: "Override work",
        rate: 80,
      });
      const a = store.snapshot().timeEntries ?? [];
      const b = store.snapshot().timeEntries ?? [];
      assert.notEqual(a, b);
      assert.notEqual(a[0], b[0]);
      assert.equal(a[0].rate, 100);
      assert.equal(a[0].rateInherited, true);
      assert.equal(a[0].hours, timeHours(50, "quarter_hour"));
      assert.equal(a[0].amount, timeAmount(50, "quarter_hour", 100));
      assert.equal(a[1].rate, 80);
      assert.equal(a[1].rateInherited, undefined);
      assert.equal(a[1].amount, timeAmount(30, "quarter_hour", 80));
      assert.equal("hours" in created, true);
      assert.equal(override.rate, 80);
      const saved = JSON.parse(readFileSync(storePath(dir), "utf8")) as {
        timeEntries: Record<string, unknown>[];
        nextIds: Record<string, number>;
      };
      for (const entry of saved.timeEntries) {
        assert.equal("hours" in entry, false);
        assert.equal("amount" in entry, false);
        assert.equal("rateInherited" in entry, false, "the view distinction is never persisted");
      }
      assert.equal(saved.timeEntries[0].minutes, 50);
      assert.equal("rate" in saved.timeEntries[0], false, "an inherited manual entry stores no rate");
      assert.equal(saved.timeEntries[0].inheritedRate, 100);
      assert.equal(saved.timeEntries[0].roundingRule, "quarter_hour");
      assert.equal(saved.timeEntries[1].rate, 80, "an explicit override stores rate");
      assert.equal("inheritedRate" in saved.timeEntries[1], false);
      assert.equal(saved.timeEntries[1].roundingRule, "quarter_hour");
      assert.equal(saved.nextIds.timeEntries, 3);
    } finally {
      await store.close();
    }
  });

  it("rolls back a failed save without consuming an id or publishing an entry", async () => {
    const dir = tempDir();
    let failRename = false;
    const store = await openStore(dir, {
      fs: {
        renameSync: (from: string, to: string) => {
          if (failRename) {
            failRename = false;
            throw new Error("simulated rename failure");
          }
          return renameSync(from, to);
        },
      },
    });
    try {
      await store.createClient({ name: "Acme" });
      await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
      failRename = true;
      await assert.rejects(
        store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-18", minutes: 30, kind: "build" }),
        PersistenceError,
      );
      assert.deepEqual(store.snapshot().timeEntries, []);
      const created = await store.createTimeEntry({
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: 30,
        kind: "build",
      });
      assert.equal(created.id, "time-1", "the failed save consumed no id");
    } finally {
      await store.close();
    }
  });
});
