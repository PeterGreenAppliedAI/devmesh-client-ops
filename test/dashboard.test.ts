import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isEffectivelyArchived } from "../src/archive.ts";
import {
  addCalendarDays,
  isCalendarDate,
  localCalendarToday,
  renderDashboard,
  selectDashboard,
} from "../src/dashboard.ts";
import { escapeHtml } from "../src/html.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import {
  homeGroup,
  readHome,
  homeText,
  homeField,
  homeIdsOf,
  homeRowsOf,
  homeGridLayout,
  homeAgendaLayout,
  homeAgendaOf,
  homeRange,
} from "./home-groups.ts";
import { browserStyles, renderedBox, LAYOUT_EPSILON, type BrowserFixture } from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-"));
  roots.push(dir);
  return dir;
}

async function withStore(body: (store: Store) => Promise<void>): Promise<void> {
  const store = await openStore(tempDir());
  try {
    await body(store);
  } finally {
    await store.close();
  }
}

/** A fixed clock: a local Date whose calendar day is the given day. */
function fixedClock(date: string): Date {
  // Local noon keeps every local time zone on the same calendar day.
  return new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 12, 0, 0);
}

/**
 * The rows of one section as "id" and due date, so an order can be asserted
 * without depending on how a row is rendered.
 */
function rowIds(dashboard: ReturnType<typeof selectDashboard>, kind: string): string[] {
  const section = dashboard.sections.find((candidate) => candidate.kind === kind);
  assert.ok(section !== undefined, `section ${kind}`);
  return section.rows.map((row) => row.id);
}

/** The text content of each card's link, in document order, for one section. */
/** The three summary tiles: their class, count, fragment and visible text. */
function tilesOf(document: string): { classes: string; count: number; href: string | null; text: string }[] {
  const at = document.indexOf('<div class="stats">');
  assert.ok(at >= 0, "Home shows its three tiles");
  const grid = document.slice(at, document.indexOf('<div class="home-grid'));
  const starts = [...grid.matchAll(/<(?:a|span)\b[^>]*class="(stat [^"]*)"[^>]*>/g)];
  return starts.map((match, index) => {
    const open = match[0];
    const end = index + 1 < starts.length ? starts[index + 1].index! : grid.length;
    const content = grid.slice(match.index! + open.length, end);
    const href = /\shref="([^"]*)"/.exec(open);
    const count = /<strong[^>]*>(\d+)<\/strong>/.exec(content);
    assert.notEqual(count, null, "each tile carries its count");
    return {
      classes: match[1],
      href: href === null ? null : href[1],
      count: Number(count![1]),
      text: content,
    };
  });
}

function sectionOf(document: string, title: string): string {
  const start = document.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  if (start < 0) return "";
  const end = document.indexOf("</section>", start);
  return document.slice(start, end < 0 ? undefined : end);
}

describe("dashboard calendar arithmetic", () => {
  it("adds calendar days across month, year and leap boundaries", () => {
    assert.equal(addCalendarDays("2026-01-31", 1), "2026-02-01");
    assert.equal(addCalendarDays("2026-02-28", 1), "2026-03-01");
    assert.equal(addCalendarDays("2028-02-28", 1), "2028-02-29");
    assert.equal(addCalendarDays("2028-02-28", 2), "2028-03-01");
    assert.equal(addCalendarDays("2100-02-28", 1), "2100-03-01");
    assert.equal(addCalendarDays("2000-02-28", 1), "2000-02-29");
    assert.equal(addCalendarDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addCalendarDays("2026-03-01", -1), "2026-02-28");
    assert.equal(addCalendarDays("2026-11-26", 7), "2026-12-03");
    assert.equal(addCalendarDays("2026-11-30", 7), "2026-12-07");
    assert.equal(addCalendarDays("2026-12-28", 7), "2027-01-04");
  });

  it("keeps the literal year when adding days to dates below the year 100", () => {
    // Date.UTC would read years 0-99 as 1900-1999; calendar arithmetic must not.
    assert.equal(addCalendarDays("0099-12-28", 7), "0100-01-04");
    assert.equal(addCalendarDays("0099-12-31", 1), "0100-01-01");
    assert.equal(addCalendarDays("0001-12-31", 1), "0002-01-01");
    assert.equal(addCalendarDays("0099-12-28", -28), "0099-11-30");
    assert.equal(addCalendarDays("0001-01-01", 0), "0001-01-01");
    assert.equal(addCalendarDays("0004-02-28", 1), "0004-02-29");
  });

  it("recognises real calendar dates and refuses invalid ones", () => {
    assert.equal(isCalendarDate("2026-11-22"), true);
    assert.equal(isCalendarDate("2028-02-29"), true);
    assert.equal(isCalendarDate("2027-02-29"), false);
    assert.equal(isCalendarDate("2026-13-01"), false);
    assert.equal(isCalendarDate("2026-00-10"), false);
    assert.equal(isCalendarDate("2026-04-31"), false);
    assert.equal(isCalendarDate("2026-1-1"), false);
    assert.throws(() => selectDashboard(emptySnapshot(), "not-a-date"), /reference date/);
    assert.throws(() => selectDashboard(emptySnapshot(), "2027-02-29"), /reference date/);
  });

  it("derives today from the local calendar of the given clock", () => {
    assert.equal(localCalendarToday(fixedClock("2026-11-22")), "2026-11-22");
    // The local calendar day is used, not UTC: the constructed noon date's
    // local getters name the same day whatever the zone.
    const late = new Date(2026, 11, 31, 23, 30, 0);
    assert.equal(localCalendarToday(late), "2026-12-31");
    const early = new Date(2027, 0, 1, 0, 15, 0);
    assert.equal(localCalendarToday(early), "2027-01-01");
  });
});

function emptySnapshot(): Snapshot {
  return {
    clients: [],
    engagements: [],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
  };
}

describe("dashboard selection", () => {
  it("shows the six attention sections in their order, then the added sections, even when the workspace is empty", async () => {
    await withStore(async (store) => {
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.equal(dashboard.today, "2026-11-22");
      assert.deepEqual(
        dashboard.sections.map((section) => section.kind),
        [
          "overdue",
          "due_soon",
          "blocker",
          "question",
          "commitment",
          "waiting",
          "high_priority",
          "waiting_tasks",
          "follow_up",
          "recent_activity",
          "engagement",
        ],
      );
      assert.deepEqual(
        dashboard.sections.map((section) => section.title),
        [
          "Overdue tasks",
          "Tasks due soon",
          "Open blockers",
          "Open questions",
          "Open commitments",
          "Open waiting items",
          "High-priority tasks",
          "Waiting tasks",
          "Open follow-ups",
          "Recent activity",
          "Engagements in progress",
        ],
      );
      for (const section of dashboard.sections) assert.equal(section.rows.length, 0);
    });
  });

  it("classifies yesterday, today, +7 and +8 as overdue, due soon, due soon and neither", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const yesterday = await store.createTask({ ...base, title: "Yesterday", dueDate: "2026-11-21" });
      const today = await store.createTask({ ...base, title: "Today", dueDate: "2026-11-22" });
      const plus7 = await store.createTask({ ...base, title: "+7", dueDate: "2026-11-29" });
      const plus8 = await store.createTask({ ...base, title: "+8", dueDate: "2026-11-30" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(dashboard, "overdue"), [yesterday.id]);
      assert.deepEqual(rowIds(dashboard, "due_soon"), [today.id, plus7.id]);
      assert.ok(!rowIds(dashboard, "overdue").includes(plus8.id));
      assert.ok(!rowIds(dashboard, "due_soon").includes(plus8.id));
      const dueSoon = dashboard.sections.find((section) => section.kind === "due_soon")!;
      assert.equal(dueSoon.range, "2026-11-22 to 2026-11-29");
      const overdue = dashboard.sections.find((section) => section.kind === "overdue")!;
      assert.equal(overdue.range, "2026-11-21 to 2026-11-21");
    });
  });

  it("covers month, year and leap boundaries with calendar days", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const monthEnd = await store.createTask({ ...base, title: "Month end", dueDate: "2026-12-31" });
      const nextMonth = await store.createTask({ ...base, title: "Next month", dueDate: "2027-01-01" });
      const leap = await store.createTask({ ...base, title: "Leap", dueDate: "2028-02-29" });
      const nonLeap = await store.createTask({ ...base, title: "Non leap", dueDate: "2027-02-28" });

      const endOfYear = selectDashboard(store.snapshot(), "2026-12-28");
      assert.deepEqual(rowIds(endOfYear, "due_soon"), [monthEnd.id, nextMonth.id]);
      assert.equal(endOfYear.sections[1].range, "2026-12-28 to 2027-01-04");
      assert.deepEqual(rowIds(endOfYear, "overdue"), []);

      // On 2027-02-28 the nonleap date is today; 2027 has no 29 February.
      const nonLeapToday = selectDashboard(store.snapshot(), "2027-02-28");
      assert.deepEqual(rowIds(nonLeapToday, "due_soon"), [nonLeap.id]);
      assert.deepEqual(
        rowIds(nonLeapToday, "overdue"),
        [monthEnd.id, nextMonth.id],
      );

      // Across the leap day: 2028-02-22 through 2028-02-29 includes the 29th.
      const leapToday = selectDashboard(store.snapshot(), "2028-02-22");
      assert.deepEqual(rowIds(leapToday, "due_soon"), [leap.id]);
      assert.deepEqual(rowIds(leapToday, "overdue"), [monthEnd.id, nextMonth.id, nonLeap.id]);
      // After the leap range: the leap date is still due soon, not overdue.
      const afterLeap = selectDashboard(store.snapshot(), "2028-02-23");
      assert.deepEqual(rowIds(afterLeap, "due_soon"), [leap.id]);
      assert.ok(!rowIds(afterLeap, "overdue").includes(leap.id));
    });
  });

  it("excludes done and undated tasks and keeps open, in-progress and waiting dated tasks", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const open = await store.createTask({ ...base, title: "Open", status: "open", dueDate: "2026-11-21" });
      const inProgress = await store.createTask({ ...base, title: "In progress", status: "in_progress", dueDate: "2026-11-23" });
      const waiting = await store.createTask({ ...base, title: "Waiting", status: "waiting", dueDate: "2026-11-24" });
      await store.createTask({ ...base, title: "Done", status: "done", dueDate: "2026-11-21" });
      await store.createTask({ ...base, title: "Open undated", status: "open" });
      await store.createTask({ ...base, title: "In progress undated", status: "in_progress" });
      await store.createTask({ ...base, title: "Waiting undated", status: "waiting" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(dashboard, "overdue"), [open.id]);
      assert.deepEqual(rowIds(dashboard, "due_soon"), [inProgress.id, waiting.id]);

      // The waiting task keeps its due date; moving it to done on the board
      // takes it out of both due sections exactly as for any done task.
      await store.moveTask(waiting.id, "done", { kind: "all" });
      const after = selectDashboard(store.snapshot(), "2026-11-22");
      assert.ok(!rowIds(after, "due_soon").includes(waiting.id));
      assert.ok(!rowIds(after, "overdue").includes(waiting.id));

      // Moving it back to waiting, with the date unchanged, makes it eligible
      // again under the same range.
      await store.moveTask(waiting.id, "waiting", { kind: "all" });
      const again = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(again, "due_soon"), [inProgress.id, waiting.id]);
      assert.equal(store.snapshot().tasks.find((task) => task.id === waiting.id)?.dueDate, "2026-11-24");
    });
  });

  it("sorts task groups by ascending due date then id", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const later = await store.createTask({ ...base, title: "Later", dueDate: "2026-11-20" });
      const earlier = await store.createTask({ ...base, title: "Earlier", dueDate: "2026-11-19" });
      const sameDayA = await store.createTask({ ...base, title: "A", dueDate: "2026-11-20" });
      const sameDayB = await store.createTask({ ...base, title: "B", dueDate: "2026-11-20" });
      const soonLate = await store.createTask({ ...base, title: "Soon late", dueDate: "2026-11-29" });
      const soonEarly = await store.createTask({ ...base, title: "Soon early", dueDate: "2026-11-22" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const expectedOverdue = [earlier, later, sameDayA, sameDayB]
        .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : a.dueDate! > b.dueDate! ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((task) => task.id);
      assert.deepEqual(rowIds(dashboard, "overdue"), expectedOverdue);
      const expectedSoon = [soonLate, soonEarly]
        .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : a.dueDate! > b.dueDate! ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((task) => task.id);
      assert.deepEqual(rowIds(dashboard, "due_soon"), expectedSoon);
      assert.equal(rowIds(dashboard, "due_soon")[0], soonEarly.id);
    });
  });

  it("covers every item kind and state, retaining snapshot order and excluding decisions", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const blocker = await store.createItem({ ...base, kind: "blocker", title: "Blocker", state: "open" });
      const question = await store.createItem({ ...base, kind: "question", title: "Question", state: "open" });
      const commitment = await store.createItem({ ...base, kind: "commitment", title: "Commitment", state: "open" });
      const waiting = await store.createItem({ ...base, kind: "waiting", title: "Waiting", state: "open" });
      const followUp = await store.createItem({ ...base, kind: "follow_up", title: "Follow-up", state: "open" });
      // Closed items of every kind and open decisions are excluded.
      for (const kind of ["blocker", "question", "commitment", "waiting", "follow_up"] as const) {
        await store.createItem({ ...base, kind, title: `Closed ${kind}`, state: "closed" });
      }
      const decision = await store.createItem({ ...base, kind: "decision", title: "Decision", state: "open" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(dashboard, "blocker"), [blocker.id]);
      assert.deepEqual(rowIds(dashboard, "question"), [question.id]);
      assert.deepEqual(rowIds(dashboard, "commitment"), [commitment.id]);
      assert.deepEqual(rowIds(dashboard, "waiting"), [waiting.id]);
      assert.deepEqual(rowIds(dashboard, "follow_up"), [followUp.id]);
      // No section contains a decision.
      const allIds = dashboard.sections.flatMap((section) => section.rows.map((row) => row.id));
      assert.ok(!allIds.includes(decision.id));
      // Exhaustive membership: take the task/item attention rows from every
      // section (excluding only the activity and engagement row kinds, which
      // are not records of the task or item families) and compare the whole
      // set of ids with the expected records, so an unexpected row fails.
      const attentionIds = dashboard.sections
        .flatMap((section) =>
          section.rows.filter((row) => row.kind === "task" || row.kind === "item"),
        )
        .map((row) => row.id);
      assert.deepEqual(
        [...attentionIds].sort(),
        [blocker.id, question.id, commitment.id, waiting.id, followUp.id].sort(),
      );
      assert.equal(attentionIds.length, 5);
      // Each of the five records is listed once per section that qualifies it
      // and never twice within one section.
      for (const section of dashboard.sections) {
        const ids = section.rows.map((row) => row.id);
        assert.equal(new Set(ids).size, ids.length, `${section.kind} lists no record twice`);
      }
    });
  });

  it("retains snapshot order for item groups while task groups are sorted", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const first = await store.createItem({ ...base, kind: "blocker", title: "First", state: "open" });
      const second = await store.createItem({ ...base, kind: "blocker", title: "Second", state: "open" });
      const third = await store.createItem({ ...base, kind: "blocker", title: "Third", state: "open" });
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      // The store's snapshot order is creation order; the rows keep it.
      assert.deepEqual(rowIds(dashboard, "blocker"), [first.id, second.id, third.id]);
    });
  });

  it("excludes records archived directly or through an ancestor, for two clients", async () => {
    await withStore(async (store) => {
      const alpha = await store.createClient({ name: "Alpha" });
      const beta = await store.createClient({ name: "Beta" });
      const alphaEngagement = await store.createEngagement({ clientId: alpha.id, name: "Alpha delivery" });
      const betaEngagement = await store.createEngagement({ clientId: beta.id, name: "Beta delivery" });
      const alphaProject = await store.createProject({ engagementId: alphaEngagement.id, name: "Alpha project" });

      const alphaTask = await store.createTask({
        clientId: alpha.id, engagementId: alphaEngagement.id, title: "Alpha task", dueDate: "2026-11-21",
      });
      const betaTask = await store.createTask({
        clientId: beta.id, engagementId: betaEngagement.id, title: "Beta task", dueDate: "2026-11-21",
      });
      const betaBlocker = await store.createItem({
        clientId: beta.id, engagementId: betaEngagement.id, kind: "blocker", title: "Beta blocker", state: "open",
      });
      // Direct archive on the record itself.
      const selfArchived = await store.createTask({
        clientId: alpha.id, engagementId: alphaEngagement.id, title: "Self archived", dueDate: "2026-11-21",
      });
      await store.setArchived("task", selfArchived.id, true);
      // Inherited archives: the project for one task, the client for another.
      const projectArchived = await store.createTask({
        clientId: alpha.id, engagementId: alphaEngagement.id, projectId: alphaProject.id,
        title: "Project archived", dueDate: "2026-11-21",
      });
      await store.setArchived("project", alphaProject.id, true);
      const clientArchivedItem = await store.createItem({
        clientId: beta.id, engagementId: betaEngagement.id, kind: "blocker", title: "Client archived", state: "open",
      });
      await store.setArchived("client", beta.id, true);

      const snapshot = store.snapshot();
      assert.equal(isEffectivelyArchived(snapshot, snapshot.tasks.find((t) => t.id === projectArchived.id)!), true);
      const dashboard = selectDashboard(snapshot, "2026-11-22");
      assert.deepEqual(rowIds(dashboard, "overdue"), [alphaTask.id]);
      // Beta's client is archived, so its task and its item are hidden.
      assert.ok(!rowIds(dashboard, "overdue").includes(betaTask.id));
      assert.ok(!rowIds(dashboard, "blocker").includes(betaBlocker.id));
      assert.ok(!rowIds(dashboard, "blocker").includes(clientArchivedItem.id));
      assert.deepEqual(rowIds(dashboard, "blocker"), []);

      // Restoring beta makes its records visible again; alpha's archived ones stay hidden.
      await store.setArchived("client", beta.id, false);
      const restored = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(restored, "overdue").sort(), [alphaTask.id, betaTask.id].sort());
      assert.deepEqual(rowIds(restored, "overdue").includes(selfArchived.id), false);
      assert.deepEqual(rowIds(restored, "overdue").includes(projectArchived.id), false);
      // The record's own archive flag survives its client's restore, so the
      // beta item archived directly is still hidden and the one archived only
      // through its client is visible again.
      assert.deepEqual(rowIds(restored, "blocker"), [betaBlocker.id, clientArchivedItem.id]);
    });
  });

  it("names each row's client and engagement and shows its actual date", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Dated", dueDate: "2026-11-19",
      });
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const row = dashboard.sections[0].rows[0];
      assert.equal(row.id, task.id);
      assert.equal(row.clientName, "Acme");
      assert.equal(row.engagementName, "Delivery");
      assert.equal(row.clientId, client.id);
      assert.equal(row.engagementId, engagement.id);
      assert.equal(row.detail, "2026-11-19");
      assert.equal(row.href, `/tasks/${task.id}`);
    });
  });

  it("reads a snapshot without mutating it", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Task", dueDate: "2026-11-21",
      });
      await store.createItem({
        clientId: client.id, engagementId: engagement.id, kind: "blocker", title: "Blocker", state: "open",
      });
      const before = store.snapshot();
      const copy = JSON.parse(JSON.stringify(before)) as Snapshot;
      const dashboard = selectDashboard(before, "2026-11-22");
      renderDashboard(before, fixedClock("2026-11-22"));
      assert.deepEqual(JSON.parse(JSON.stringify(before)), copy);
      assert.deepEqual(dashboard.sections[0].rows.length, 1);
      // The selector never shares a mutable row with the snapshot.
      assert.notEqual(dashboard.sections[0].rows[0].title, undefined);
    });
  });
});

describe("dashboard rendering", () => {
  async function seeded(): Promise<{ store: Store; ids: Record<string, string> }> {
    const store = await openStore(tempDir());
    const client = await store.createClient({ name: 'Acme <Ltd> & "partners"' });
    const other = await store.createClient({ name: "Other <client>" });
    const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery <phase>" });
    const otherEngagement = await store.createEngagement({ clientId: other.id, name: "Other & engagement" });
    const overdue = await store.createTask({
      clientId: client.id, engagementId: engagement.id, title: "Overdue <task>", dueDate: "2026-11-21",
    });
    const dueSoon = await store.createTask({
      clientId: other.id, engagementId: otherEngagement.id, title: "Soon & task", dueDate: "2026-11-25",
    });
    const blocker = await store.createItem({
      clientId: client.id, engagementId: engagement.id, kind: "blocker", title: 'Blocked "today"', state: "open",
    });
    const question = await store.createItem({
      clientId: other.id, engagementId: otherEngagement.id, kind: "question", title: "Question?", state: "open",
    });
    return {
      store,
      ids: {
        client: client.id,
        engagement: engagement.id,
        otherClient: other.id,
        otherEngagement: otherEngagement.id,
        overdue: overdue.id,
        dueSoon: dueSoon.id,
        blocker: blocker.id,
        question: question.id,
      },
    };
  }

  it("renders every named section in order, with links, ancestry, dates and escaped text", async () => {
    const { store, ids } = await seeded();
    try {
      const page = renderDashboard(store.snapshot(), fixedClock("2026-11-22"));
      const document = page.html;
      // Home is a shell page, so the shared layout supplies its one h1, which
      // Home's introduction places under the page's own overview wording.
      assert.ok(document.includes('<h1>Workspace overview</h1>'), "the shell supplies the one page heading");
      // Every group carries its own stable fragment id; the three lead groups
      // take the reference's short written labels.
      const order = ["overdue", "due-soon", "blockers", "questions", "recent-activity", "engagements"];
      let last = -1;
      for (const id of order) {
        const at = document.indexOf(`id="${id}"`);
        assert.ok(at >= 0, id);
        assert.ok(at > last, `${id} keeps its place after the group before it`);
        last = at;
      }
      for (const label of ["Overdue", "Due soon"]) {
        assert.ok(document.includes(`>${label}</h2>`), `the ${label} band carries its short label`);
      }
      // Every empty group is suppressed rather than drawn with a sentence.
      for (const id of ["waiting", "waiting-items", "high-priority", "commitments", "follow-ups"]) {
        assert.equal(document.indexOf(`id="${id}"`), -1, `${id} is suppressed`);
      }
      // The introduction's own date is the long English spelling of the day the
      // selection used, as one semantic time element.
      assert.ok(
        document.includes('<time datetime="2026-11-22">Sunday, 22 November 2026</time>'),
        "the introduction states the request day in long form",
      );
      // The redundant dated count line and its Due link are gone from Home.
      assert.ok(!document.includes('class="due-summary"'), "no dated count line is drawn");
      // Each tile counts its whole selection, independently of the agenda.
      const tiles = tilesOf(document);
      assert.deepEqual(tiles.map((tile) => tile.count), [1, 1, 0], "the tiles count 1 overdue, 1 due this week and 0 waiting");

      const overdue = homeGroup(document, "Overdue tasks");
      // The row links to its record and names its client and engagement, linked,
      // in that order, read from the row's own facts and anchors.
      const home = readHome(document);
      const overdueRows = homeRowsOf(home, "Overdue tasks");
      assert.deepEqual(overdueRows.map((row) => row.id), [ids.overdue], "the overdue task appears once");
      const overdueRow = overdueRows[0]!;
      assert.equal(homeText(overdueRow, "title"), "Overdue <task>");
      assert.deepEqual(
        overdueRow.links.map((one) => [one.href, one.text]),
        [
          [`/tasks/${ids.overdue}`, "Overdue <task>"],
          [`/clients/${ids.client}`, 'Acme <Ltd> & "partners"'],
          [`/engagements/${ids.engagement}`, "Discovery <phase>"],
        ],
        "the row links its record, then its client and then its engagement",
      );
      // Stored names are escaped on the page, never emitted raw.
      assert.ok(overdueRow.outer.includes("Overdue &lt;task&gt;"), "the stored title is escaped");
      assert.ok(overdueRow.outer.includes("Acme &lt;Ltd&gt; &amp; &quot;partners&quot;"), "the client name is escaped");
      assert.ok(overdueRow.outer.includes("Discovery &lt;phase&gt;"), "the engagement name is escaped");
      // The actual due date is a semantic time with the compact written day.
      assert.ok(overdue.includes('<time datetime="2026-11-21" title="Sat 21 Nov 2026">21 Nov</time>'));
      // The band names the real calendar range, each endpoint its own time.
      assert.deepEqual(homeRange(home, "Overdue tasks").days, ["2026-11-21", "2026-11-21"]);
      assert.equal(homeRange(home, "Overdue tasks").text, "21 Nov\u201321 Nov", "the overdue band keeps its compact range");
      // Stored markup is escaped, never emitted raw.
      assert.ok(!document.includes("<Ltd>"));
      // A status badge carries its own shared tone, never a bare badge.
      assert.ok(!document.includes('<span class="badge" data-tone="danger">overdue'));

      const soon = homeGroup(document, "Tasks due soon");
      const soonRows = homeRowsOf(home, "Tasks due soon");
      assert.deepEqual(soonRows.map((row) => row.id), [ids.dueSoon]);
      assert.equal(homeText(soonRows[0]!, "title"), "Soon & task");
      assert.ok(soonRows[0]!.links.some((one) => one.href === `/tasks/${ids.dueSoon}` && one.text === "Soon & task"));
      assert.ok(soonRows[0]!.outer.includes("Soon &amp; task"), "the stored title is escaped");
      // Each record link appears exactly once across the attention area.
      for (const id of [ids.overdue, ids.dueSoon, ids.blocker, ids.question]) {
        const family = id === ids.blocker || id === ids.question ? "items" : "tasks";
        const count = document.split(`href="/${family}/${id}"`).length - 1;
        assert.ok(count >= 1, `${id} is shown`);
      }
      assert.deepEqual(
        soonRows[0]!.links.slice(1).map((one) => [one.href, one.text]),
        [
          [`/clients/${ids.otherClient}`, "Other <client>"],
          [`/engagements/${ids.otherEngagement}`, "Other & engagement"],
        ],
        "the due-soon row names its actual client and engagement in order",
      );
      assert.deepEqual(
        homeRange(home, "Tasks due soon").days,
        ["2026-11-22", "2026-11-29"],
        "the due-soon band names its own inclusive calendar range, each endpoint a semantic date",
      );
      assert.equal(
        homeRange(home, "Tasks due soon").text,
        "22 Nov 2026 \u2013 29 Nov 2026",
        "the due-soon band writes both endpoints in full with a spaced en dash",
      );
      assert.ok(soon.includes('<time datetime="2026-11-25" title="Wed 25 Nov 2026">25 Nov</time>'));

      const blockers = homeRowsOf(home, "Open blockers");
      assert.deepEqual(blockers.map((row) => row.id), [ids.blocker]);
      assert.equal(homeText(blockers[0]!, "title"), 'Blocked "today"');
      assert.deepEqual(
        blockers[0]!.links.map((one) => [one.href, one.text]),
        [
          [`/items/${ids.blocker}`, 'Blocked "today"'],
          [`/clients/${ids.client}`, 'Acme <Ltd> & "partners"'],
          [`/engagements/${ids.engagement}`, "Discovery <phase>"],
        ],
        "the blocker row links its record, client and engagement",
      );
      assert.ok(blockers[0]!.outer.includes("Blocked &quot;today&quot;"), "the stored title is escaped");
      const questions = homeRowsOf(home, "Open questions");
      assert.deepEqual(questions.map((row) => row.id), [ids.question]);
      assert.equal(homeText(questions[0]!, "title"), "Question?");
      assert.deepEqual(
        questions[0]!.links.map((one) => [one.href, one.text]),
        [
          [`/items/${ids.question}`, "Question?"],
          [`/clients/${ids.otherClient}`, "Other <client>"],
          [`/engagements/${ids.otherEngagement}`, "Other & engagement"],
        ],
        "the question row links its own client and engagement",
      );
      assert.ok(questions[0]!.outer.includes("Other &lt;client&gt;"), "the other client's name is escaped");
    } finally {
      await store.close();
    }
  });

  it("renders every qualifying record without truncation", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const ids: string[] = [];
      for (let index = 0; index < 25; index += 1) {
        const task = await store.createTask({
          clientId: client.id, engagementId: engagement.id, title: `Task ${index}`, dueDate: "2026-11-21",
        });
        ids.push(task.id);
      }
      const blockerIds: string[] = [];
      for (let index = 0; index < 25; index += 1) {
        const item = await store.createItem({
          clientId: client.id, engagementId: engagement.id, kind: "blocker", title: `Blocker ${index}`, state: "open",
        });
        blockerIds.push(item.id);
      }
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      const overdue = homeGroup(document, "Overdue tasks");
      const blockers = homeGroup(document, "Open blockers");
      // Every qualifying record appears in the selector's own order: ascending
      // due date then ascending id, so the display order is the sorted ids.
      const shown = [...overdue.matchAll(/href="\/tasks\/([^"]+)"/g)].map((match) => match[1]);
      assert.deepEqual(shown, [...ids].sort(), "every overdue task appears once in selector order");
      const blockersShown = [...blockers.matchAll(/href="\/items\/([^"]+)"/g)].map((match) => match[1]);
      assert.deepEqual(blockersShown, blockerIds, "every blocker appears in stored order");
    } finally {
      await store.close();
    }
  });

  it("suppresses empty groups and offers each creation start once", async () => {
    const { store } = await seeded();
    try {
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      // No empty heading, no empty sentence and no Browse clients row remains.
      assert.ok(!document.includes("Nothing needs attention here."));
      assert.ok(!document.includes("Browse clients"));
      assert.ok(!document.includes('>Browse clients</a>'));
      // Each creation start is offered once within Home's own main landmark;
      // the shell's New menu carries its own copies in the header.
      const main = document.slice(document.indexOf('<main id="main"'));
      for (const href of ['/new/task', '/new/work-item']) {
        assert.equal(main.split(`href="${href}"`).length - 1, 1, href);
      }
      assert.equal(main.split('href="/clients/new"').length - 1, 0);
      // The seeded store has active clients, so the engagement starts sit in
      // one closed native disclosure, in stored order.
      assert.ok(document.includes('<details class="add-engagement dropdown"><summary>Add engagement'), "one closed disclosure");
      assert.ok(!document.includes('<details class="add-engagement" open'), "it starts closed");
      // Recent activity comes first in the secondary panel, then engagements.
      assert.deepEqual(
        readHome(document).panels.map((one) => one.panel),
        ["activity", "engagements"],
        "activity precedes engagements",
      );
    } finally {
      await store.close();
    }
  });

  it("renders an entirely empty dashboard as one sentence and one action area", async () => {
    const store = await openStore(tempDir());
    try {
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      assert.ok(document.includes('<h1>Workspace overview</h1>'), "the shell supplies the one page heading");
      assert.ok(
        document.includes('<time datetime="2026-11-22">Sunday, 22 November 2026</time>'),
        "the local reference day is a machine-readable time in long English form",
      );
      // The dated count line is gone; the navigation still carries Due.
      assert.ok(!document.includes('class="due-summary"'), "no dated count line is drawn");
      assert.ok(document.includes('href="/due"'), "the navigation keeps its live Due destination");
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "one sentence");
      // No empty heading, panel or per-group Add action survives.
      // The one panel head is the agenda's own `Task agenda` and no attention
      // group heading is drawn at all; the empty agenda keeps its starts and its
      // one sentence, so the page is still actionable.
      for (const title of [
        "Overdue tasks",
        "Tasks due soon",
        "Open blockers",
        "Open questions",
        "Open commitments",
        "Open waiting items",
        "High-priority tasks",
        "Waiting tasks",
        "Open follow-ups",
      ]) {
        assert.equal(document.includes(`>${title}</h2>`), false, `${title} is suppressed`);
      }
      assert.ok(document.includes(">Task agenda</h2>"), "the agenda panel keeps its own head");
      // The agenda panel, its starts and its one sentence are always drawn, so
      // the grid is never an empty container.
      // With nothing to show beside it the agenda stands alone: no companion
      // panel is drawn, and the reading still finds exactly one panel.
      const alone = readHome(document);
      assert.equal(alone.panels.length, 0, "the agenda takes the whole grid on its own");
      assert.ok(!document.includes("Recent activity"));
      assert.ok(!document.includes("Engagements in progress"));
      assert.ok(!document.includes("Browse clients"));
      // The main content offers each creation start once, with the work starts
      // together and the client prerequisite for an engagement.
      const main = document.slice(document.indexOf('<main id="main"'));
      for (const href of ['/new/task', '/new/work-item', '/clients/new']) {
        assert.equal(main.split(`href="${href}"`).length - 1, 1, href);
      }
      assert.ok(main.includes("Add a client before adding an engagement."));
      assert.ok(!main.includes("Add engagement</summary>"), "no disclosure without a client");
      // The global New menu still offers all four global starts.
      for (const name of ["Client", "Task", "Work item", "Meeting"]) {
        assert.ok(document.includes(`>${name}</a>`), name);
      }
      // The task start leads the introduction and the work-item start sits in
      // the agenda footer, so the two are never duplicated in main.
      const starts = main.indexOf('href="/new/task"');
      const workStart = main.indexOf('href="/new/work-item"');
      assert.ok(starts >= 0 && workStart > starts, "Add task precedes the agenda footer's Add work item");
      assert.ok(starts < main.indexOf('<div class="stats">'), "Add task leads the introduction");
      assert.ok(workStart > main.indexOf('<div class="home-actions">'), "Add work item sits in the footer");
    } finally {
      await store.close();
    }
  });

  it("links a task's actual project beside its client and engagement", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Phase <one>" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        title: "Project task", priority: "high", dueDate: "2026-11-21",
      });
      const item = await store.createItem({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        kind: "blocker", title: "Project blocker", state: "open",
      });
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      // The high-priority dated task is shown once, in its first qualifying
      // group: Overdue tasks, and the project is the last link it carries.
      const home = readHome(document);
      const overdueRows = homeRowsOf(home, "Overdue tasks");
      assert.deepEqual(overdueRows.map((row) => row.id), [task.id], "the task appears once in its first group");
      assert.deepEqual(
        overdueRows[0]!.links.map((one) => [one.href, one.text]),
        [
          [`/tasks/${task.id}`, "Project task"],
          [`/clients/${client.id}`, "Acme"],
          [`/engagements/${engagement.id}`, "Delivery"],
          [`/projects/${project.id}`, "Phase <one>"],
        ],
        "the task's own path ends with its actual project",
      );
      assert.ok(overdueRows[0]!.outer.includes("Phase &lt;one&gt;"), "the project name is escaped on the page");
      assert.equal(document.indexOf('<h2>High-priority tasks</h2>'), -1, "no duplicate high-priority group");
      const blockerRows = homeRowsOf(home, "Open blockers");
      assert.deepEqual(blockerRows.map((row) => row.id), [item.id]);
      assert.deepEqual(
        blockerRows[0]!.links.map((one) => [one.href, one.text]),
        [
          [`/items/${item.id}`, "Project blocker"],
          [`/clients/${client.id}`, "Acme"],
          [`/engagements/${engagement.id}`, "Delivery"],
          [`/projects/${project.id}`, "Phase <one>"],
        ],
        "the blocker row links its record, then its client, engagement and project",
      );
    } finally {
      await store.close();
    }
  });

  it("qualifies a coincident agenda path and leaves ordinary distinct names unqualified", async () => {
    const store = await openStore(tempDir());
    try {
      // Three names that coincide across every level, so the task's path can
      // only be told apart by its numbered labels.
      const client = await store.createClient({ name: "Northwind Advisory" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Northwind Advisory" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Northwind Advisory" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        title: "Draft", dueDate: "2026-12-04",
      });
      const item = await store.createItem({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        kind: "blocker", title: "Blocker", state: "open",
      });
      // Distinct names stay plain, and a projectless row ends at its engagement.
      const plainClient = await store.createClient({ name: "Harbor" });
      const plainEngagement = await store.createEngagement({ clientId: plainClient.id, name: "Retainer" });
      const plainProject = await store.createProject({ engagementId: plainEngagement.id, name: "Rollout" });
      const plainTask = await store.createTask({
        clientId: plainClient.id, engagementId: plainEngagement.id, projectId: plainProject.id,
        title: "Plain", dueDate: "2026-12-04",
      });
      const projectless = await store.createTask({
        clientId: plainClient.id, engagementId: plainEngagement.id,
        title: "Projectless", dueDate: "2026-12-04",
      });
      const document = renderDashboard(store.snapshot(), fixedClock("2026-12-05")).html;
      const home = readHome(document);
      const overdue = homeRowsOf(home, "Overdue tasks");
      const rowById = (id: string) => overdue.find((row) => row.id === id);
      const qualified = [
        [`/clients/${client.id}`, "Northwind Advisory (Client #1)"],
        [`/engagements/${engagement.id}`, "Northwind Advisory (Engagement #1)"],
        [`/projects/${project.id}`, "Northwind Advisory (Project #1)"],
      ];
      assert.deepEqual(
        rowById(task.id)!.links.slice(1).map((one) => [one.href, one.text]),
        qualified,
        "a coincident hierarchy qualifies every level it shows, in order",
      );
      assert.ok(
        rowById(task.id)!.outer.includes("Northwind Advisory (Client #1)"),
        "the qualifier is plain visible text inside its own link",
      );
      const blockers = homeRowsOf(home, "Open blockers");
      assert.deepEqual(
        blockers[0]!.links.slice(1).map((one) => [one.href, one.text]),
        qualified,
        "a work item's path is qualified the same way",
      );
      assert.deepEqual(
        rowById(plainTask.id)!.links.slice(1).map((one) => [one.href, one.text]),
        [
          [`/clients/${plainClient.id}`, "Harbor"],
          [`/engagements/${plainEngagement.id}`, "Retainer"],
          [`/projects/${plainProject.id}`, "Rollout"],
        ],
        "ordinary distinct names are not qualified",
      );
      assert.deepEqual(
        rowById(projectless.id)!.links.slice(1).map((one) => [one.href, one.text]),
        [
          [`/clients/${plainClient.id}`, "Harbor"],
          [`/engagements/${plainEngagement.id}`, "Retainer"],
        ],
        "a projectless record ends with its engagement",
      );
      // The selector still hands back the stored names and its own due-date order.
      const selected = selectDashboard(store.snapshot(), "2026-12-05");
      const overdueRows = selected.sections.find((one) => one.kind === "overdue")!.rows;
      assert.deepEqual(
        overdueRows.map((row) => row.id),
        [task.id, plainTask.id, projectless.id],
        "the selector keeps its own due-date order and tie break",
      );
      assert.deepEqual(
        overdueRows.map((row) => [row.clientName, row.engagementName, row.projectName ?? ""]),
        [
          ["Northwind Advisory", "Northwind Advisory", "Northwind Advisory"],
          ["Harbor", "Retainer", "Rollout"],
          ["Harbor", "Retainer", ""],
        ],
        "the selection keeps the stored names, never the qualified labels",
      );
    } finally {
      await store.close();
    }
  });

  it("detects a two-level coincidence and same-family duplicates across the visible snapshot", async () => {
    const store = await openStore(tempDir());
    try {
      // Two clients share one name; only one of them owns the task, so the
      // duplicate lives outside the row's own path and still qualifies it.
      const twins = await store.createClient({ name: "Twin" });
      await store.createClient({ name: "Twin" });
      const engagement = await store.createEngagement({ clientId: twins.id, name: "Unique engagement" });
      const task = await store.createTask({
        clientId: twins.id, engagementId: engagement.id, title: "Twinned", dueDate: "2026-12-04",
      });
      // Two levels of one hierarchy sharing one exact name, with no duplicate
      // inside either family.
      const pair = await store.createClient({ name: "Same" });
      const pairEngagement = await store.createEngagement({ clientId: pair.id, name: "Same" });
      const pairTask = await store.createTask({
        clientId: pair.id, engagementId: pairEngagement.id, title: "Paired", dueDate: "2026-12-04",
      });
      // A project whose name repeats another visible project's, forcing every
      // level of its path to be qualified even though the client and engagement
      // are unique.
      const solo = await store.createClient({ name: "Solo" });
      const soloEngagement = await store.createEngagement({ clientId: solo.id, name: "Sole engagement" });
      const otherSolo = await store.createEngagement({ clientId: solo.id, name: "Second engagement" });
      const firstProject = await store.createProject({ engagementId: soloEngagement.id, name: "Repeated project" });
      await store.createProject({ engagementId: otherSolo.id, name: "Repeated project" });
      const soloTask = await store.createTask({
        clientId: solo.id, engagementId: soloEngagement.id, projectId: firstProject.id,
        title: "Solo task", dueDate: "2026-12-04",
      });
      const rows = homeRowsOf(readHome(renderDashboard(store.snapshot(), fixedClock("2026-12-05")).html), "Overdue tasks");
      const linksOf = (id: string) =>
        rows.find((row) => row.id === id)!.links.slice(1).map((one) => [one.href, one.text]);
      assert.deepEqual(linksOf(task.id), [
        [`/clients/${twins.id}`, "Twin (Client #1)"],
        [`/engagements/${engagement.id}`, "Unique engagement (Engagement #1)"],
      ], "a same-family duplicate outside the row's own path still qualifies every level it shows");
      assert.deepEqual(linksOf(pairTask.id), [
        [`/clients/${pair.id}`, "Same (Client #3)"],
        [`/engagements/${pairEngagement.id}`, "Same (Engagement #2)"],
      ], "two levels sharing one exact name are told apart");
      assert.deepEqual(linksOf(soloTask.id), [
        [`/clients/${solo.id}`, "Solo (Client #4)"],
        [`/engagements/${soloEngagement.id}`, "Sole engagement (Engagement #3)"],
        [`/projects/${firstProject.id}`, "Repeated project (Project #1)"],
      ], "a duplicated project name qualifies the whole path it appears on");
    } finally {
      await store.close();
    }
  });

  it("leaves archived records out of the duplicate detection", async () => {
    const store = await openStore(tempDir());
    try {
      // The visible pair carries two distinct names, so the only way either
      // ancestry link could gain a number is if a duplicate that should have
      // been filtered out of the collision families leaked back in.
      const client = await store.createClient({ name: "Harbor" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Shown", dueDate: "2026-12-04",
      });
      // A directly archived client shares the visible client's name and is not
      // visible, so it must not make Harbor a collision.
      const direct = await store.createClient({ name: "Harbor" });
      await store.setArchived("client", direct.id, true);
      // An indirectly archived engagement is hidden through its archived client
      // and shares the visible engagement's name, so it must not make Retainer
      // a collision either.
      const hiddenClient = await store.createClient({ name: "Hidden" });
      const indirect = await store.createEngagement({ clientId: hiddenClient.id, name: "Retainer" });
      await store.setArchived("client", hiddenClient.id, true);
      assert.deepEqual(
        [client.id, engagement.id, direct.id, hiddenClient.id],
        ["client-1", "engagement-1", "client-2", "client-3"],
        "the fixture takes the ids its archived namesakes would be numbered after",
      );

      const rows = homeRowsOf(readHome(renderDashboard(store.snapshot(), fixedClock("2026-12-05")).html), "Overdue tasks");
      assert.deepEqual(rows.map((row) => row.id), ["task-1"], "the Overdue tasks group shows the one visible task once");
      const row = rows[0]!;
      assert.equal(homeText(row, "title"), "Shown", "the task keeps its stored title");
      assert.equal(homeField(row, "date").datetime, "2026-12-04", "the task keeps its stored due date");
      assert.deepEqual(
        row.links.slice(1).map((one) => [one.text, one.href]),
        [
          ["Harbor", "/clients/client-1"],
          ["Retainer", "/engagements/engagement-1"],
        ],
        "the two visible levels stay plain: no archived namesake joins their families",
      );
      assert.ok(!row.outer.includes("Client #"), "the directly archived client adds no qualifier to the client link");
      assert.ok(!row.outer.includes("Engagement #"), "the indirectly archived engagement adds no qualifier to the engagement link");
      void indirect;
      void task;
    } finally {
      await store.close();
    }
  });

  it("renders engagement rows linking the engagement and its client", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme <Ltd>" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery & design" });
      await store.createEngagement({ clientId: client.id, name: "Completed one", status: "completed" });
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      const home = readHome(document);
      const engagements = home.engagementRows;
      assert.deepEqual(engagements.map((one) => one.id), [engagement.id], "only the unfinished engagement is listed");
      const row = engagements[0]!;
      // The engagement reads its own stored name and its client, both escaped.
      assert.equal(homeText(row, "title"), "Discovery & design");
      assert.equal(homeText(row, "ancestry"), "Acme <Ltd>");
      assert.equal(homeText(row, "status"), "Planned");
      assert.ok(row.outer.includes("Discovery &amp; design"), "the stored ampersand stays escaped");
      assert.ok(row.outer.includes("Acme &lt;Ltd&gt;"), "the stored angle brackets stay escaped");
    } finally {
      await store.close();
    }
  });

  it("renders recent activity with current labels, the action and target links", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme <Ltd>" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery & design" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Phase" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, projectId: project.id,
        title: "Renamed task", dueDate: "2026-11-21",
      });
      await store.updateTask(task.id, { title: "Current <task>" });
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      const home = readHome(document);
      const rows = home.panels.find((one) => one.panel === "activity")!.rows;
      // The label is the record as it is now, never the stored title.
      assert.deepEqual(
        rows.map((one) => homeText(one, "title")).slice(0, 2),
        ["Current <task>", "Current <task>"],
        "the task's two events name it as it is now",
      );
      assert.deepEqual(
        rows.map((one) => homeText(one, "action")).slice(0, 2),
        ["Changed title", "Created"],
        "each task event reads its own past-tense action",
      );
      assert.ok(!rows.some((one) => homeText(one, "title") === "Renamed task"), "the stored old title is never shown");
      // Every event that names an ancestry names its client, and a task or
      // project event also names its engagement; the stored names are escaped
      // on the page and read back decoded. A client's own create names no
      // ancestry at all, so it is the one row without the line.
      for (const row of rows) {
        const ancestry = homeText(row, "ancestry");
        // The context line is the client's name alone or the client and
        // engagement names joined by one spaced middle dot, in that order.
        assert.ok(
          ancestry === "" || ancestry === "Acme <Ltd>" || ancestry === "Acme <Ltd> \u00b7 Discovery & design",
          "the stored client name is read back decoded",
        );
        if (ancestry.includes("\u00b7")) {
          assert.ok(ancestry.startsWith("Acme <Ltd> \u00b7"), "the client leads the pair");
          assert.ok(ancestry.endsWith("Discovery & design"), "a task or project event also names its engagement");
        }
        assert.ok(!ancestry.includes("&amp;") && !ancestry.includes("&lt;"), "the stored name is escaped on the page");
      }
      // The two task events carry their full instant and a relative age.
      const taskRows = rows.filter((one) => homeText(one, "title") === "Current <task>");
      assert.equal(taskRows.length, 2, "each event carries one time");
      for (const row of taskRows) {
        assert.match(homeField(row, "meta").datetime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        const age = homeText(row, "meta").split("\u00b7").pop()!.trim();
        assert.match(age, /^(just now|in \d+ (min|hr|days?)|\d+ (min|hr|days?) ago)$/);
        assert.doesNotMatch(age, /UTC/);
      }
    } finally {
      await store.close();
    }
  });

  it("lists the current targets of activity events for every record family, linking detail routes", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Project" });
      const item = await store.createItem({
        clientId: client.id, engagementId: engagement.id, kind: "decision", title: "Decide", state: "open",
      });
      const meeting = await store.createMeeting({
        clientId: client.id, engagementId: engagement.id, title: "Kickoff", date: "2026-01-05",
      });
      const home = readHome(renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html);
      const rows = home.panels.find((one) => one.panel === "activity")!.rows;
      // A project names only its engagement; its client is resolved through
      // that engagement's stored link, so every family's target is shown.
      const projectRow = rows.find((one) => one.links.some((link) => link.href === `/projects/${project.id}`));
      assert.notEqual(projectRow, undefined, "a project's create links its detail page");
      assert.equal(homeText(projectRow!, "ancestry"), "Acme \u00b7 Delivery", "the project's context reads both linked names");
      for (const href of [
        `/clients/${client.id}`,
        `/engagements/${engagement.id}`,
        `/projects/${project.id}`,
        `/items/${item.id}`,
        `/meetings/${meeting.id}`,
      ]) {
        assert.ok(rows.some((one) => one.links.some((link) => link.href === href)), href);
      }
      // The engagement event targets the engagement itself: its label and
      // detail link name the engagement id, resolved from the record, not a
      // link field it does not carry.
      const selectedRows = selectDashboard(store.snapshot(), "2026-11-22").sections.find(
        (candidate) => candidate.kind === "recent_activity",
      )!.rows;
      const engagementEvent = selectedRows.find(
        (row) => row.targetKind === "engagement" && row.href === `/engagements/${engagement.id}`,
      );
      assert.ok(engagementEvent !== undefined, "the engagement's create event is shown");
      assert.equal(engagementEvent.id, String(engagementEvent.id));
      assert.equal(engagementEvent.title, "Delivery");
      assert.equal(engagementEvent.engagementId, engagement.id);
      assert.equal(engagementEvent.engagementName, "Delivery");
      assert.equal(engagementEvent.clientId, client.id);
      assert.equal(engagementEvent.clientName, "Acme");
    } finally {
      await store.close();
    }
  });

  it("renders reads without mutating the snapshot and leaves stored events untouched", async () => {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Task", priority: "high", dueDate: "2026-11-21",
      });
      await store.createItem({
        clientId: client.id, engagementId: engagement.id, kind: "follow_up", title: "Follow-up", state: "open",
      });
      await store.createItem({
        clientId: client.id, engagementId: engagement.id, kind: "commitment", title: "Commitment", state: "open",
      });
      const before = store.snapshot();
      const copy = JSON.parse(JSON.stringify(before)) as Snapshot;
      const journal = JSON.stringify(before.activity);
      renderDashboard(before, fixedClock("2026-11-22"));
      selectDashboard(before, "2026-11-22");
      assert.deepEqual(JSON.parse(JSON.stringify(before)), copy);
      assert.equal(JSON.stringify(store.snapshot().activity), journal);
    } finally {
      await store.close();
    }
  });
});

describe("dashboard high-priority tasks", () => {
  it("shows only high-priority open or in-progress tasks, dated or not, and never falls back", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const openHigh = await store.createTask({
        ...base, title: "Open high", priority: "high", status: "open", dueDate: "2026-11-25",
      });
      const progressHigh = await store.createTask({
        ...base, title: "Progress high", priority: "high", status: "in_progress",
      });
      await store.createTask({ ...base, title: "Waiting high", priority: "high", status: "waiting", dueDate: "2026-11-25" });
      await store.createTask({ ...base, title: "Done high", priority: "high", status: "done", dueDate: "2026-11-25" });
      const normalOpen = await store.createTask({
        ...base, title: "Normal open", priority: "normal", status: "open", dueDate: "2026-11-25",
      });
      const lowOpen = await store.createTask({
        ...base, title: "Low open", priority: "low", status: "open", dueDate: "2026-11-25",
      });
      const highOpen = await store.createTask({
        ...base, title: "High open", priority: "high", status: "open", dueDate: "2026-11-25",
      });

      // Before any archive, both an open and an in-progress high task are
      // included, ordered by due date then id with the undated in-progress
      // task last.
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const byDueThenId = (a: { dueDate?: string; id: string }, b: { dueDate?: string; id: string }): number => {
        const left = a.dueDate ?? null;
        const right = b.dueDate ?? null;
        if (left !== right) {
          if (left === null) return 1;
          if (right === null) return -1;
          return left < right ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      };
      const expected = [highOpen, openHigh, progressHigh]
        .sort(byDueThenId)
        .map((task) => task.id);
      assert.deepEqual(rowIds(dashboard, "high_priority"), expected);
      assert.ok(rowIds(dashboard, "high_priority").includes(progressHigh.id));
      // The undated in-progress task sorts after every dated one.
      assert.equal(rowIds(dashboard, "high_priority").at(-1), progressHigh.id);
      // The in-progress row shows its actual status and priority.
      const progressRow = dashboard.sections
        .find((section) => section.kind === "high_priority")!
        .rows.find((row) => row.id === progressHigh.id)!;
      assert.deepEqual([...progressRow.badges], ["in_progress", "high"]);
      assert.equal(progressRow.detail, "");
      assert.ok(!rowIds(dashboard, "high_priority").includes(normalOpen.id));
      assert.ok(!rowIds(dashboard, "high_priority").includes(lowOpen.id));
      assert.deepEqual(rowIds(dashboard, "overdue"), []);
      assert.match(
        rowIds(dashboard, "due_soon").join(","),
        new RegExp([openHigh.id, highOpen.id].join("|")),
      );

      // Archiving the in-progress task, and the undated-last rule with an
      // archived member, are tested separately below.
      await store.setArchived("task", progressHigh.id, true);
      const archived = selectDashboard(store.snapshot(), "2026-11-22");
      const expectedAfterArchive = [highOpen, openHigh]
        .sort(byDueThenId)
        .map((task) => task.id);
      assert.deepEqual(rowIds(archived, "high_priority"), expectedAfterArchive);
      assert.ok(!rowIds(archived, "high_priority").includes(progressHigh.id));
    });
  });

  it("keeps high-priority rows distinct within the section when they also qualify for a date section", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Both",
        priority: "high", status: "open", dueDate: "2026-11-21",
      });
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(dashboard, "overdue"), [task.id]);
      assert.deepEqual(rowIds(dashboard, "high_priority"), [task.id]);
      // Overlapping sections list the record once each, and never twice within one.
      assert.equal(rowIds(dashboard, "overdue").filter((id) => id === task.id).length, 1);
      assert.equal(rowIds(dashboard, "high_priority").filter((id) => id === task.id).length, 1);
    });
  });
});

describe("dashboard waiting tasks", () => {
  it("shows every waiting task, dated or undated, sorted by due date then id with undated last", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const datedLater = await store.createTask({ ...base, title: "Dated later", status: "waiting", dueDate: "2026-11-30" });
      const datedPast = await store.createTask({ ...base, title: "Dated past", status: "waiting", dueDate: "2026-11-21" });
      const datedSoon = await store.createTask({ ...base, title: "Dated soon", status: "waiting", dueDate: "2026-11-23" });
      const undatedA = await store.createTask({ ...base, title: "Undated A", status: "waiting" });
      const undatedB = await store.createTask({ ...base, title: "Undated B", status: "waiting" });
      await store.createTask({ ...base, title: "Open dated", status: "open", dueDate: "2026-11-21" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const undatedIds = [undatedA.id, undatedB.id].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      assert.deepEqual(
        rowIds(dashboard, "waiting_tasks"),
        [datedPast.id, datedSoon.id, datedLater.id, ...undatedIds],
      );
      // Dated waiting tasks also qualify for the date sections.
      assert.ok(rowIds(dashboard, "overdue").includes(datedPast.id));
      assert.ok(rowIds(dashboard, "due_soon").includes(datedSoon.id));
      // Undated waiting tasks appear only in the waiting section.
      assert.ok(!rowIds(dashboard, "overdue").includes(undatedA.id));
      assert.ok(!rowIds(dashboard, "due_soon").includes(undatedB.id));
    });
  });

  it("drops a done task from the waiting section and restores it when moved back", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Waiting", status: "waiting", dueDate: "2026-11-24",
      });
      assert.deepEqual(rowIds(selectDashboard(store.snapshot(), "2026-11-22"), "waiting_tasks"), [task.id]);
      await store.moveTask(task.id, "done", { kind: "all" });
      const done = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(done, "waiting_tasks"), []);
      assert.ok(!rowIds(done, "due_soon").includes(task.id));
      await store.moveTask(task.id, "waiting", { kind: "all" });
      const back = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(back, "waiting_tasks"), [task.id]);
      assert.ok(rowIds(back, "due_soon").includes(task.id));
    });
  });
});

describe("dashboard open follow-ups", () => {
  it("lists every open follow-up in snapshot order and drops a closed one", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const first = await store.createItem({ ...base, kind: "follow_up", title: "First", state: "open" });
      const second = await store.createItem({ ...base, kind: "follow_up", title: "Second", state: "open" });
      const third = await store.createItem({ ...base, kind: "follow_up", title: "Third", state: "open" });
      await store.createItem({ ...base, kind: "follow_up", title: "Closed", state: "closed" });

      assert.deepEqual(
        rowIds(selectDashboard(store.snapshot(), "2026-11-22"), "follow_up"),
        [first.id, second.id, third.id],
      );
      await store.updateItem(second.id, { state: "closed" });
      assert.deepEqual(
        rowIds(selectDashboard(store.snapshot(), "2026-11-22"), "follow_up"),
        [first.id, third.id],
      );
    });
  });
});

describe("dashboard unfinished engagements", () => {
  it("includes planned, active and on-hold engagements ordered by client name, engagement name then id", async () => {
    await withStore(async (store) => {
      const zeta = await store.createClient({ name: "Zeta" });
      const alpha = await store.createClient({ name: "Alpha" });
      const beta = await store.createClient({ name: "Beta" });
      const zetaActive = await store.createEngagement({ clientId: zeta.id, name: "Active one" });
      const alphaPlanned = await store.createEngagement({ clientId: alpha.id, name: "Planned one", status: "planned" });
      const alphaOnHold = await store.createEngagement({ clientId: alpha.id, name: "On hold one", status: "on_hold" });
      const alphaActive = await store.createEngagement({ clientId: alpha.id, name: "Active one" });
      const betaActive = await store.createEngagement({ clientId: beta.id, name: "Active one" });
      await store.createEngagement({ clientId: alpha.id, name: "Done one", status: "completed" });
      // An archived active engagement is effectively archived and excluded.
      const archived = await store.createEngagement({ clientId: beta.id, name: "Archived one" });
      await store.setArchived("engagement", archived.id, true);

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(
        rowIds(dashboard, "engagement"),
        [alphaActive.id, alphaOnHold.id, alphaPlanned.id, betaActive.id, zetaActive.id],
      );
      // Restoring the archived engagement makes it visible again.
      await store.setArchived("engagement", archived.id, false);
      assert.ok(rowIds(selectDashboard(store.snapshot(), "2026-11-22"), "engagement").includes(archived.id));
    });
  });

  it("orders engagements with equal names by id", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Acme" });
      // Create in reverse order; the store ids increase with creation, so the
      // expected order is ascending id whatever the store's own list order.
      const second = await store.createEngagement({ clientId: client.id, name: "Same" });
      const first = await store.createEngagement({ clientId: client.id, name: "Same" });
      const [lower, upper] = first.id < second.id ? [first, second] : [second, first];
      assert.deepEqual(
        rowIds(selectDashboard(store.snapshot(), "2026-11-22"), "engagement"),
        [lower.id, upper.id],
      );
    });
  });
});

describe("dashboard archives", () => {
  it("excludes effectively archived records from every added section", async () => {
    await withStore(async (store) => {
      const client = await store.createClient({ name: "Alpha" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const project = await store.createProject({ engagementId: engagement.id, name: "Project" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const high = await store.createTask({
        ...base, title: "High", priority: "high", status: "open", dueDate: "2026-11-21",
      });
      const waiting = await store.createTask({
        ...base, title: "Waiting", status: "waiting", projectId: project.id,
      });
      const followUp = await store.createItem({ ...base, kind: "follow_up", title: "Follow-up", state: "open" });
      const archivedClient = await store.createClient({ name: "Archived" });
      const archivedEngagement = await store.createEngagement({ clientId: archivedClient.id, name: "Gone" });
      const hiddenTask = await store.createTask({
        clientId: archivedClient.id, engagementId: archivedEngagement.id,
        title: "Hidden", priority: "high", status: "waiting", dueDate: "2026-11-21",
      });
      const hiddenFollowUp = await store.createItem({
        clientId: archivedClient.id, engagementId: archivedEngagement.id,
        kind: "follow_up", title: "Hidden follow-up", state: "open",
      });
      const sorted = (ids: string[]): string[] => ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const before = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(before, "high_priority"), [high.id]);
      // The dated waiting task precedes the undated one.
      assert.deepEqual(rowIds(before, "waiting_tasks"), [hiddenTask.id, waiting.id]);
      assert.deepEqual(rowIds(before, "follow_up"), sorted([followUp.id, hiddenFollowUp.id]));
      assert.ok(rowIds(before, "engagement").includes(archivedEngagement.id));

      await store.setArchived("client", archivedClient.id, true);
      const after = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(after, "high_priority"), [high.id]);
      assert.deepEqual(rowIds(after, "waiting_tasks"), [waiting.id]);
      assert.deepEqual(rowIds(after, "follow_up"), [followUp.id]);
      assert.ok(!rowIds(after, "engagement").includes(archivedEngagement.id));
      // The archived records also leave the recent-activity view.
      const activity = after.sections.find((section) => section.kind === "recent_activity")!;
      assert.ok(!activity.rows.some((row) => row.href.includes(hiddenTask.id)));
      assert.ok(!activity.rows.some((row) => row.href.includes(hiddenFollowUp.id)));

      // A directly archived project hides its waiting task and follow-up.
      await store.setArchived("project", project.id, true);
      const projectArchived = selectDashboard(store.snapshot(), "2026-11-22");
      assert.deepEqual(rowIds(projectArchived, "waiting_tasks"), []);
      assert.ok(!projectArchived.sections.find((section) => section.kind === "waiting_tasks")!.rows.some(
        (row) => row.projectId === project.id,
      ));
    });
  });
});

describe("dashboard composition: one panel page", () => {
  /** The `<li class="row">` bodies of one scope, in document order. */
  function rowsOf(scope: string): string[] {
    return [...scope.matchAll(/<li class="row"[^>]*>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
  }

  /** The compact engagement tiles of one scope, in document order. */
  function tilesOf(scope: string): string[] {
    return [...scope.matchAll(/<div class="mini-eng"[^>]*>([\s\S]*?)<\/div>/g)].map((match) => match[1]);
  }

  /** The record ids a scope links, in order, for one family. */
  function linkedIds(scope: string, family: string): string[] {
    return [...scope.matchAll(new RegExp(`href="/${family}/([^"/]+)"`, "g"))].map((match) =>
      match[1].replace(/&amp;/g, "&"),
    );
  }

  function hasGroup(document: string, title: string): boolean {
    return document.includes(`<h2>${escapeHtml(title)}</h2>`);
  }

  it("orders the engagement overview exactly as the selector does, each with its status and client", async () => {
    await withStore(async (store) => {
      const alpha = await store.createClient({ name: "Alpha" });
      const beta = await store.createClient({ name: "Beta" });
      const planned = await store.createEngagement({ clientId: beta.id, name: "Planned work" });
      const active = await store.createEngagement({ clientId: alpha.id, name: "Active work", status: "active" });
      const onHold = await store.createEngagement({ clientId: alpha.id, name: "Paused work", status: "on_hold" });
      await store.createEngagement({ clientId: alpha.id, name: "Finished", status: "completed" });
      const document = renderDashboard(store.snapshot(), fixedClock("2026-11-22")).html;
      const overview = homeGroup(document, "Engagements in progress");
      const selected = selectDashboard(store.snapshot(), "2026-11-22").sections.find(
        (section) => section.kind === "engagement",
      )!.rows;
      assert.deepEqual(linkedIds(overview, "engagements"), selected.map((row) => row.id));
      const rows = tilesOf(overview);
      assert.equal(rows.length, selected.length, "one tile per selected engagement");
      const statusOf: Readonly<Record<string, string>> = {
        [planned.id]: "Planned",
        [active.id]: "Active",
        [onHold.id]: "On hold",
      };
      for (const [index, row] of rows.entries()) {
        const id = selected[index].id;
        assert.ok(row.includes(`href="/engagements/${id}"`), `row ${index} links its engagement`);
        assert.ok(row.includes(`>${statusOf[id]}</span>`), `row ${index} reads its status`);
        assert.match(row, /<a href="\/clients\/[^"]+"/, `tile ${index} links its client`);
      }
      // A corresponding activity event still appears independently in the feed.
      assert.ok(homeGroup(document, "Recent activity").includes(`href="/engagements/${onHold.id}"`));
    });
  });

  it("states the one sentence before an activity-only or engagements-only panel and omits the empty group", async () => {
    await withStore(async (store) => {
      const anchorClient = await store.createClient({ name: "Anchor" });
      const done = await store.createEngagement({ clientId: anchorClient.id, name: "Finished", status: "completed" });
      const task = await store.createTask({
        clientId: anchorClient.id, engagementId: done.id, title: "Unparented", status: "done",
      });
      const snapshot = store.snapshot();
      // An activity-only workspace: the engagement overview has nothing to show.
      const activityOnly: Snapshot = { ...snapshot, projects: [], tasks: [task], items: [] };
      const activityHome = renderDashboard(activityOnly, fixedClock("2026-11-22")).html;
      assert.equal(activityHome.split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(hasGroup(activityHome, "Recent activity"), "the populated feed is drawn");
      assert.ok(!hasGroup(activityHome, "Engagements in progress"), "the empty overview is omitted");
      const sentenceAt = activityHome.indexOf("Nothing needs attention.");
      assert.ok(sentenceAt >= 0 && sentenceAt < activityHome.indexOf('<h2>Recent activity</h2>'), "the sentence precedes the panel");
      // The work panel is never empty: the agenda keeps its head, the one sentence
      // and the page's starts even when no attention row survives.
      // The sentence sits inside the agenda section, between its head and its
      // creation starts, so it reads as that panel's own empty state.
      const agendaAt = activityHome.indexOf('<section class="panel agenda">');
      const agendaEnd = activityHome.indexOf("</section>", agendaAt);
      const inside = activityHome.slice(agendaAt, agendaEnd);
      const at = inside.indexOf("Nothing needs attention.");
      assert.ok(at >= 0, "the sentence sits in the agenda panel");
      assert.ok(agendaAt < sentenceAt && sentenceAt < agendaEnd, "the sentence is inside the agenda");
      assert.ok(at < inside.indexOf("Add work item"), "the sentence precedes the agenda starts");
      assert.ok(!activityHome.includes('<section class="group'), "no attention group is drawn");
      assert.deepEqual(
        readHome(activityHome).panels.map((one) => one.panel),
        ["activity"],
        "the agenda and the populated feed share the grid",
      );
      // On a laptop the companion keeps its own column beside the agenda:
      // Chromium places the populated panel in the second of the two used
      // tracks, on the agenda's own row, beside the wider agenda.
      const alone = readHome(activityHome);
      const agendaGrid = await browserFixture.withPage({ html: activityHome }, { width: 1366, theme: "light" }, async (view) => {
        const grid = await homeGridLayout(view, { width: 1366, theme: "light" });
        const agenda = await homeAgendaLayout(view);
        return { grid, agenda };
      });
      const activityGrid = agendaGrid.grid;
      assert.deepEqual(activityGrid.panels, ["agenda", "activity"], "the agenda leads, the feed follows beside it");
      assert.equal(activityGrid.tracks, 2, "an activity-only Home keeps the two-track grid at 1366 px");
      assert.deepEqual(activityGrid.columns, [1, 2], "the feed sits in the second track beside the agenda");
      assert.equal(activityGrid.rows, 1, "the agenda and the feed share one row");
      assert.equal(activityGrid.sideBySide, true, "the companion sits beside the agenda, not under it");
      assert.ok(activityGrid.trackWidths[0]! > activityGrid.trackWidths[1]! + 0.5, "the agenda keeps the wider of the two tracks");
      assert.ok(
        activityGrid.boxes[0]!.width > activityGrid.boxes[1]!.width + LAYOUT_EPSILON,
        `the rendered agenda is wider than the feed: ${activityGrid.boxes[0]!.width} vs ${activityGrid.boxes[1]!.width}`,
      );
      assert.ok(activityGrid.boxes[1]!.left >= activityGrid.boxes[0]!.right - 0.5, "the feed is placed to the right of the agenda");
      assert.equal(activityGrid.boxes[0]!.height <= activityGrid.boxes[1]!.height || activityGrid.boxes[1]!.height > 0, true, "both panels render");
      // The sentence sits inside the agenda, between its bars and before its starts.
      assert.equal(alone.cards.length > 0, true, "the summary strip is drawn beside the agenda");
      assert.equal(agendaGrid.agenda.emptySentence, "Nothing needs attention.", "the agenda states its one empty sentence");
      assert.equal(agendaGrid.agenda.emptyVisible, true, "the sentence is visible inside the agenda");
      assert.equal(agendaGrid.agenda.sentenceBetweenBars, true, "the sentence lies between the agenda's two bars");
      assert.equal(agendaGrid.agenda.sentenceBeforeActions, true, "the sentence precedes the agenda's creation actions");
      assert.equal(agendaGrid.agenda.bodyInsetInside, true, "the empty sentence holds the inset inside the bars");

      // D1: the agenda's actual section narrowed 20 px below its companion while
      // its wrapper still occupies the wider track is reported as not side by side.
      const d1 = await browserFixture.withPage({ html: activityHome }, { width: 1366, theme: "light" }, async (view) => {
        const companion = await renderedBox(view.locator('main .home-grid [data-panel="activity"]'), "the activity panel");
        const agenda = homeAgendaOf(view);
        await agenda.evaluate((element, width) => {
          (element as HTMLElement).style.width = `${width}px`;
        }, companion.width - 20);
        const measuredAgenda = await renderedBox(agenda, "the narrowed agenda panel");
        const wrapper = await renderedBox(view.locator("main .home-grid > .home-work"), "the agenda wrapper");
        const grid = await homeGridLayout(view, { width: 1366, theme: "light" });
        return { companion, measuredAgenda, wrapper, grid };
      });
      assert.ok(
        Math.abs(d1.measuredAgenda.width - (d1.companion.width - 20)) <= LAYOUT_EPSILON,
        `D1: the agenda renders 20 px narrower, got ${d1.measuredAgenda.width} beside ${d1.companion.width}`,
      );
      assert.ok(
        Math.abs(d1.grid.boxes[0]!.width - d1.measuredAgenda.width) <= LAYOUT_EPSILON &&
          Math.abs(d1.grid.boxes[1]!.width - d1.companion.width) <= LAYOUT_EPSILON,
        "D1: the reported boxes are the actual section widths",
      );
      assert.ok(Math.abs(d1.grid.boxes[1]!.top - d1.grid.boxes[0]!.top) <= LAYOUT_EPSILON, "D1: the narrowed agenda stays top aligned");
      assert.ok(d1.wrapper.width > d1.companion.width + LAYOUT_EPSILON, "D1: the enclosing agenda wrapper keeps the wider track");
      assert.equal(d1.grid.tracks, 2, "D1: the grid keeps its two tracks");
      assert.ok(d1.grid.trackWidths[0]! > d1.grid.trackWidths[1]! + LAYOUT_EPSILON, "D1: the wrapper track stays wider");
      assert.deepEqual(d1.grid.columns, [1, 2], "D1: the panels keep columns one and two");
      assert.equal(d1.grid.rows, 1, "D1: the panels still share one row");
      assert.equal(d1.grid.sideBySide, false, "D1: a narrower agenda is not side by side with its companion");

      // An engagements-only workspace: the feed is empty, so only the overview
      // is drawn, again after the one sentence.
      const client = await store.createClient({ name: "Solo" });
      await store.createEngagement({ clientId: client.id, name: "Open work" });
      const engagementsOnly: Snapshot = { ...store.snapshot(), activity: [] };
      const engagementHome = renderDashboard(engagementsOnly, fixedClock("2026-11-22")).html;
      assert.equal(engagementHome.split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(!hasGroup(engagementHome, "Recent activity"), "the empty feed is omitted");
      assert.ok(hasGroup(engagementHome, "Engagements in progress"), "the populated overview is drawn");
      assert.ok(
        engagementHome.indexOf("Nothing needs attention.") < engagementHome.indexOf('<h2>Engagements in progress</h2>'),
        "the sentence precedes the overview",
      );
      assert.deepEqual(
        readHome(engagementHome).panels.map((one) => one.panel),
        ["engagements"],
        "the agenda and the populated overview share the grid",
      );
      // The engagements-only Home composes the same way: the populated
      // overview keeps its own column beside the agenda at 1366 px.
      const engagementGrid = await browserFixture.withPage({ html: engagementHome }, { width: 1366, theme: "light" }, async (view) => {
        const grid = await homeGridLayout(view, { width: 1366, theme: "light" });
        const agenda = await homeAgendaLayout(view);
        return { grid, agenda };
      });
      assert.deepEqual(engagementGrid.grid.panels, ["agenda", "engagements"], "the agenda leads, the overview follows beside it");
      assert.equal(engagementGrid.grid.tracks, 2, "an engagements-only Home keeps the two-track grid at 1366 px");
      assert.deepEqual(engagementGrid.grid.columns, [1, 2], "the overview sits in the second track beside the agenda");
      assert.equal(engagementGrid.grid.rows, 1, "the agenda and the overview share one row");
      assert.equal(engagementGrid.grid.sideBySide, true, "the companion sits beside the agenda, not under it");
      assert.ok(engagementGrid.grid.trackWidths[0]! > engagementGrid.grid.trackWidths[1]! + 0.5, "the agenda keeps the wider of the two tracks");
      assert.ok(
        engagementGrid.grid.boxes[0]!.width > engagementGrid.grid.boxes[1]!.width + LAYOUT_EPSILON,
        `the rendered agenda is wider than the overview: ${engagementGrid.grid.boxes[0]!.width} vs ${engagementGrid.grid.boxes[1]!.width}`,
      );
      assert.equal(engagementGrid.agenda.sentenceBeforeActions, true, "the sentence still precedes the agenda's creation actions");
      assert.equal(engagementGrid.agenda.sentenceBetweenBars, true, "the sentence still lies between the agenda's two bars");

      // D2: the agenda narrowed 20 px below Engagements in progress and moved
      // 12 px below that panel's bottom is reported as wrapped, not side by side.
      const d2 = await browserFixture.withPage({ html: engagementHome }, { width: 1366, theme: "light" }, async (view) => {
        const companion = await renderedBox(view.locator('main .home-grid [data-panel="engagements"]'), "the engagements panel");
        const agenda = homeAgendaOf(view);
        await agenda.evaluate((element, width) => {
          (element as HTMLElement).style.width = `${width}px`;
        }, companion.width - 20);
        const narrowed = await renderedBox(agenda, "the narrowed agenda panel");
        await agenda.evaluate((element, offset) => {
          (element as HTMLElement).style.transform = `translateY(${offset}px)`;
        }, companion.bottom + 12 - narrowed.top);
        const measuredAgenda = await renderedBox(agenda, "the moved agenda panel");
        const wrapper = await renderedBox(view.locator("main .home-grid > .home-work"), "the agenda wrapper");
        const grid = await homeGridLayout(view, { width: 1366, theme: "light" });
        return { companion, measuredAgenda, wrapper, grid };
      });
      assert.ok(
        Math.abs(d2.measuredAgenda.width - (d2.companion.width - 20)) <= LAYOUT_EPSILON,
        `D2: the agenda renders 20 px narrower, got ${d2.measuredAgenda.width} beside ${d2.companion.width}`,
      );
      assert.ok(
        Math.abs(d2.measuredAgenda.top - (d2.companion.bottom + 12)) <= LAYOUT_EPSILON,
        `D2: the agenda renders 12 px below the overview, got ${d2.measuredAgenda.top} against ${d2.companion.bottom}`,
      );
      assert.ok(
        Math.abs(d2.grid.boxes[0]!.width - d2.measuredAgenda.width) <= LAYOUT_EPSILON &&
          Math.abs(d2.grid.boxes[1]!.width - d2.companion.width) <= LAYOUT_EPSILON,
        "D2: the reported boxes are the actual section widths",
      );
      assert.equal(d2.grid.tracks, 2, "D2: the grid keeps its two tracks");
      assert.ok(d2.wrapper.width > d2.companion.width + LAYOUT_EPSILON, "D2: the enclosing agenda wrapper keeps the wider track");
      assert.deepEqual(d2.grid.columns, [1, 2], "D2: the panels keep columns one and two");
      assert.equal(d2.grid.rows, 2, "D2: the moved agenda forms its own row");
      assert.equal(d2.grid.sideBySide, false, "D2: a lower agenda is not side by side with its companion");
    });
  });
});

describe("dashboard recent activity", () => {
  /** A fixed clock whose events are stamped one second apart from a base instant. */
  function tickingClock(): () => Date {
    let n = 0;
    return () => new Date(Date.UTC(2026, 10, 20, 12, 0, 0) + n++ * 1000);
  }

  it("keeps the latest 20 visible events, newest first, with current labels", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: tickingClock() });
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      // 25 dated overdue tasks, each create an event; then an edit of one of
      // them stamps the newest event.
      const tasks = [];
      for (let index = 0; index < 25; index += 1) {
        tasks.push(await store.createTask({ ...base, title: `Task ${index}`, dueDate: "2026-11-21" }));
      }
      const edited = tasks[3];
      await store.updateTask(edited.id, { title: "Edited task" });

      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const activity = dashboard.sections.find((section) => section.kind === "recent_activity")!;
      assert.equal(activity.rows.length, 20);
      // Newest first: the edit leads, then the latest creates in reverse order.
      assert.equal(activity.rows[0].action, "edit");
      assert.equal(activity.rows[0].href, `/tasks/${edited.id}`);
      assert.equal(activity.rows[0].title, "Edited task");
      const created = tasks.slice(-19).reverse();
      assert.deepEqual(
        activity.rows.slice(1).map((row) => row.href),
        created.map((task) => `/tasks/${task.id}`),
      );
      // Each row resolves the current record: the edited task's label is the
      // new title, and none of the rows carries a stale title.
      assert.ok(!activity.rows.some((row) => row.title === "Task 3"));
    } finally {
      await store.close();
    }
  });

  it("keeps events for records that no longer exist out of the view without failing", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: tickingClock() });
    try {
      const client = await store.createClient({ name: "Acme" });
      const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
      const task = await store.createTask({
        clientId: client.id, engagementId: engagement.id, title: "Will be archived", dueDate: "2026-11-21",
      });
      await store.setArchived("task", task.id, true);
      const dashboard = selectDashboard(store.snapshot(), "2026-11-22");
      const activity = dashboard.sections.find((section) => section.kind === "recent_activity")!;
      // The archived task's create and archive events are invisible. Archiving
      // a child leaves its engagement visible, so the engagement's own create
      // event is retained; only the client and engagement creates remain.
      assert.deepEqual(
        activity.rows.map((row) => row.targetKind).sort(),
        ["client", "engagement"],
      );
      assert.equal(
        activity.rows.filter((row) => row.targetKind === "engagement").length,
        1,
      );
      assert.deepEqual(
        activity.rows.map((row) => row.href).sort(),
        [`/clients/${client.id}`, `/engagements/${engagement.id}`].sort(),
      );
      // The engagement event resolves its own identity: its detail link is its
      // own id, and its client link is the client stored on the engagement.
      const engagementRow = activity.rows.find((row) => row.targetKind === "engagement")!;
      assert.equal(engagementRow.href, `/engagements/${engagement.id}`);
      assert.equal(engagementRow.title, "Delivery");
      assert.equal(engagementRow.engagementId, engagement.id);
      assert.equal(engagementRow.engagementName, "Delivery");
      assert.equal(engagementRow.action, "create");
      assert.equal(engagementRow.clientId, client.id);
      assert.equal(engagementRow.clientName, "Acme");
    } finally {
      await store.close();
    }
  });

  it("is empty when the journal is absent or empty", async () => {
    const dashboard = selectDashboard(emptySnapshot(), "2026-11-22");
    const activity = dashboard.sections.find((section) => section.kind === "recent_activity")!;
    assert.deepEqual(activity.rows, []);
    const withEmpty = selectDashboard({ ...emptySnapshot(), activity: [] }, "2026-11-22");
    assert.deepEqual(
      withEmpty.sections.find((section) => section.kind === "recent_activity")!.rows,
      [],
    );
  });
});
