/**
 * Remembered Show done and Show closed on the client detail page, end to end
 * over real loopback HTTP: the Current tasks card reveals the client's done
 * tasks under the shared periods and the Work items card reveals its closed
 * items across every kind in one history, each behind its own counted switch,
 * while the Meetings stack keeps its own history and the two choices stay
 * independent.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type Routes } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ClientPage, ClientRow } from "./client-page.ts";
import { readScopedHistorySwitch, readHistoryPeriodsIn } from "./history-page.ts";
import { attrOf, type PageElement } from "./page-reader.ts";
import { LAYOUT_EPSILON, browserStyles, launchChromium, renderedBox } from "./browser-styles.ts";

const browserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-history-"));
  roots.push(dir);
  return dir;
}

/** Pin the local system day at midday so no time zone moves the reference day. */
function withSystemClock(read: () => Date): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(read().getTime());
      else super(...(args as [number]));
    }

    static override now(): number {
      return read().getTime();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = Real;
  };
}

/** Point the injected clock at one stored day and return its restore callback. */
function clockOn(year: number, month: number, date: number): () => void {
  return withSystemClock(() => new Date(year, month - 1, date, 12, 0, 0));
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string>; cookie?: string } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function cookieOf(reply: Reply): string {
  const raw = reply.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (first ?? "").split(";")[0] ?? "";
}

function seeded(questionTitle?: string): string {
  const directory = tempDir();
  writeFileSync(
    join(directory, "workspace.json"),
    JSON.stringify({
      schemaVersion: 6,
      clients: [
        {
          id: "client-1",
          name: "Northwind Advisory",
          background: "",
          contacts: "",
          stakeholders: "",
          requirements: "",
          objectives: "",
        },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Discovery", objectives: "", status: "active" },
        { id: "engagement-2", clientId: "client-1", name: "Delivery", objectives: "", status: "active" },
      ],
      projects: [
        { id: "project-1", engagementId: "engagement-1", name: "Pricing review", objectives: "", status: "active" },
        {
          id: "project-2",
          engagementId: "engagement-1",
          name: "Legacy audit",
          objectives: "",
          status: "completed",
          archived: true,
        },
      ],
      tasks: [
        {
          id: "task-1",
          clientId: "client-1",
          engagementId: "engagement-1",
          projectId: "project-1",
          title: "Waiting on the client",
          status: "waiting",
          priority: "high",
          owner: "Sam Rivera",
          dueDate: "2027-01-15",
          context: "",
        },
        {
          id: "task-2",
          clientId: "client-1",
          engagementId: "engagement-1",
          projectId: "project-1",
          title: "Dated done task",
          status: "done",
          priority: "normal",
          owner: "",
          context: "",
          finishedOn: "2026-12-17",
        },
        {
          id: "task-3",
          clientId: "client-1",
          engagementId: "engagement-2",
          title: "Undated done task",
          status: "done",
          priority: "normal",
          owner: "",
          context: "",
        },
        {
          id: "task-4",
          clientId: "client-1",
          engagementId: "engagement-1",
          projectId: "project-2",
          title: "Archived project done task",
          status: "done",
          priority: "normal",
          owner: "",
          context: "",
          finishedOn: "2026-12-16",
        },
      ],
      items: questionTitle === undefined ? [
        {
          id: "item-1",
          clientId: "client-1",
          engagementId: "engagement-1",
          kind: "blocker",
          title: "Await finance approval",
          context: "",
          state: "open",
        },
        {
          id: "item-2",
          clientId: "client-1",
          engagementId: "engagement-1",
          kind: "decision",
          title: "Pricing sheet is out of date",
          context: "",
          state: "open",
        },
        {
          id: "item-3",
          clientId: "client-1",
          engagementId: "engagement-1",
          kind: "question",
          title: "Closed question",
          context: "",
          state: "closed",
          finishedOn: "2026-12-17",
        },
        {
          id: "item-4",
          clientId: "client-1",
          engagementId: "engagement-2",
          kind: "decision",
          title: "Closed decision",
          context: "",
          state: "closed",
          finishedOn: "2026-12-10",
        },
      ] : [
        {
          id: "item-1",
          clientId: "client-1",
          engagementId: "engagement-1",
          kind: "question",
          title: questionTitle!,
          context: "",
          state: "open",
        },
      ],
      meetings: [
        {
          id: "meeting-1",
          clientId: "client-1",
          engagementId: "engagement-1",
          title: "Weekly check-in",
          date: "2026-12-03",
          notes: "",
        },
      ],
      activity: [],
      nextActivityId: 1,
      transcripts: [],
      nextIds: { clients: 2, engagements: 3, projects: 3, tasks: 5, items: 5, meetings: 2 },
    }),
    "utf8",
  );
  return directory;
}

const IDS = {
  client: "client-1",
  waiting: "task-1",
  doneWeek: "task-2",
  doneUndated: "task-3",
  doneArchived: "task-4",
  blocker: "item-1",
  decision: "item-2",
  closedQuestion: "item-3",
  closedDecision: "item-4",
  meeting: "meeting-1",
} as const;

async function started(
  clock: () => Date,
  questionTitle?: string,
): Promise<{ origin: string; store: Store; close(): Promise<void> }> {
  const store = await openStore(seeded(questionTitle), { now: clock });
  const server = await startServer({
    store,
    port: 0,
    routes: { ...registerRoutes(store), ...appRoutes(store, { now: clock }) } as Routes,
  });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

describe("client detail: remembered Show done and Show closed", () => {
  it("reveals the client's done tasks under their periods and keeps the enabled choice", async () => {
    const restore = clockOn(2026, 12, 18);
    const app = await started(() => new Date(2026, 11, 18, 12, 0, 0));
    const server = { origin: app.origin };
    try {
      const w = IDS;
      const path = `/clients/${w.client}`;

      // At 18 December the page shows only the waiting task, with Show done
      // counted for the two visible done tasks and off.
      const page = await send(server.origin, { path });
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const current = read.section("current-tasks");
      assert.ok(current !== undefined);
      assert.deepEqual(current!.rows.map((row) => row.id), [w.waiting], "only the waiting task is current");
      const showDone = readScopedHistorySwitch(read.page, current!.element, "done");
      assert.equal(showDone.label, "Show done 2");
      assert.equal(showDone.enabled, false);
      assert.equal(showDone.formAction, "/preferences/history");
      assert.equal(showDone.formMethod, "post");
      assert.equal(showDone.fields["value"], "1");
      assert.equal(showDone.fields["kind"], "done");
      assert.equal(showDone.fields["returnTo"], path);
      const hidden = readHistoryPeriodsIn(read.page, current!.element, (element: PageElement) =>
        attrOf(element, "data-record-id"),
      );
      assert.deepEqual(hidden, [], "the finished groups are revealed only when the choice is on");

      // Activating the switch stores the choice and redirects back to the page.
      const toggled = await send(server.origin, {
        method: "POST",
        path: showDone.formAction,
        form: showDone.fields,
      });
      assert.equal(toggled.status, 303);
      assert.equal(String(toggled.headers.location), path);
      const cookie = cookieOf(toggled);
      assert.match(cookie, /^devmesh_show_done=/);

      // The remembered choice reveals the dated done task under This week and
      // leaves the undated one in the collapsed Earlier group.
      const enabled = await send(server.origin, { path, cookie });
      const enabledRead = new ClientPage(enabled.body);
      const enabledCurrent = enabledRead.section("current-tasks")!;
      const periods = readHistoryPeriodsIn(enabledRead.page, enabledCurrent.element, (element) => element);
      assert.deepEqual(
        periods.map((one) => [one.period, one.count]),
        [
          ["this-week", "1"],
          ["earlier", "1"],
        ],
        "the three visible done tasks group into This week and Earlier",
      );
      assert.deepEqual(
        periods.map((one) => one.open),
        [true, false],
        "This week opens and Earlier stays collapsed",
      );
      const weekRows = readHistoryPeriodsIn(enabledRead.page, enabledCurrent.element, (element) => element)[0]!;
      const weekIds = weekRows.rows.map((row) => attrOf(row, "data-record-id"));
      assert.ok(weekIds.includes(w.doneWeek), "the dated done task sits under This week");
      assert.equal(enabledRead.page.descendants(weekRows.element).some((e) => e.text.includes("Finished on")), true);

      // Opening Earlier exposes the undated legacy task with its own message,
      // its detail link and its named edit link.
      const bodyText = enabled.body;
      assert.ok(bodyText.includes("Undated done task"), "the undated legacy task is revealed");
      assert.ok(bodyText.includes(`href="/tasks/${w.doneUndated}"`), "its detail link is present");
      assert.ok(bodyText.includes(`href="/tasks/${w.doneUndated}/edit"`), "its named edit link is present");
      assert.ok(bodyText.includes("Edit Undated done task"), "its edit control is named");
      // The archived project's task is excluded from the visible selection.
      assert.ok(!bodyText.includes(`/tasks/${w.doneArchived}`), "an archived project's task is not visible");

      // Fresh browser state keeps the choice off and the count unchanged.
      const fresh = await send(server.origin, { path });
      const freshRead = new ClientPage(fresh.body);
      assert.equal(
        readScopedHistorySwitch(freshRead.page, freshRead.section("current-tasks")!.element, "done").enabled,
        false,
      );
      // The board link leaves for the client's own board.
      assert.equal(freshRead.boardLink?.href, `${path}/kanban`);
    } finally {
      await app.close();
      restore();
    }
  });

  it("reveals closed work items across every kind once behind Show closed, keeping Meetings apart", async () => {
    const restore = clockOn(2026, 12, 18);
    const app = await started(() => new Date(2026, 11, 18, 12, 0, 0));
    const server = { origin: app.origin };
    try {
      const w = IDS;
      const path = `/clients/${w.client}`;
      const meeting = { id: IDS.meeting };

      const page = await send(server.origin, { path });
      const read = new ClientPage(page.body);
      // The open blocker and open decision are drawn in their own cards:
      // Open blockers beneath Current tasks and Decisions beneath Meetings.
      // The one Work items card keeps the shared Show closed switch and its
      // history, so the closed kinds still live in one place.
      const workItems = read.section("work-items");
      assert.ok(workItems !== undefined, "the Work items card is drawn");
      assert.equal(workItems!.title, "Work items");
      const showClosed = readScopedHistorySwitch(read.page, workItems!.element, "closed");
      assert.equal(showClosed.label, "Show closed 2");
      assert.equal(showClosed.enabled, false);
      assert.equal(showClosed.fields["returnTo"], path);
      const blockers = read.section("open-blockers");
      assert.ok(blockers !== undefined, "the Open blockers card is drawn");
      assert.equal(blockers!.title, "Open blockers");
      assert.equal(blockers!.row(w.blocker)?.status, "Open");
      assert.equal(blockers!.row(w.blocker)?.kind, "Blocker");
      const decisionCard = read.section("decisions");
      assert.ok(decisionCard !== undefined, "the Decisions card is drawn");
      assert.equal(decisionCard!.title, "Decisions");
      assert.equal(decisionCard!.row(w.decision)?.kind, "Decision");
      assert.equal(decisionCard!.link("Add work item"), undefined, "Decisions offers no creation action");
      assert.equal(
        workItems!.link("Add work item")?.href,
        `/new/work-item?client=${w.client}`,
        "the Work items header owns the client's one Add work item beside its switch",
      );
      // The Work items card carries no open band of its own for the two cards,
      // and no closed row is listed before the switch is enabled.
      assert.deepEqual(
        read.page.within(workItems!.element, "data-work-group").map((one) => attrOf(one, "data-work-group")),
        [],
        "the Work items card repeats neither card as a nested band",
      );
      assert.equal(
        workItems!.link("Add work item")?.href,
        `/new/work-item?client=${w.client}`,
        "the Work items header owns the client's one Add work item",
      );
      assert.ok(!workItems!.rows.some((row) => row.id === w.closedQuestion));
      assert.ok(!workItems!.rows.some((row) => row.id === w.closedDecision));
      assert.ok(!blockers!.rows.some((row) => row.id === w.closedQuestion));
      assert.ok(!decisionCard!.rows.some((row) => row.id === w.closedDecision));

      // The Meetings stack carries its own history, and the Show done choice on
      // Current tasks is still off.
      assert.deepEqual(read.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"]);
      assert.equal(read.meetingsSection?.row(IDS.meeting)?.title, "Weekly check-in");
      const showDone = readScopedHistorySwitch(read.page, read.section("current-tasks")!.element, "done");
      assert.equal(showDone.enabled, false);

      // Enabling Show closed adds the closed question under This week and the
      // closed decision under Last week, each once, with its Closed badge and
      // its own date line.
      const toggled = await send(server.origin, { method: "POST", path: showClosed.formAction, form: showClosed.fields });
      const cookie = cookieOf(toggled);
      const revealed = await send(server.origin, { path, cookie });
      const revealedRead = new ClientPage(revealed.body);
      const revealedWork = revealedRead.section("work-items")!;
      const periods = readHistoryPeriodsIn(revealedRead.page, revealedWork.element, (element) => element);
      assert.deepEqual(
        periods.map((one) => [one.period, one.count]),
        [
          ["this-week", "1"],
          ["last-week", "1"],
        ],
        "one shared history groups the closed kinds into This week and Last week",
      );
      const rowIds = periods.flatMap((one) =>
        one.rows.map((row) => attrOf(row, "data-record-id")),
      );
      assert.deepEqual([...rowIds].sort(), [w.closedQuestion, w.closedDecision].sort());
      assert.equal(revealed.body.split(`href="/items/${w.closedQuestion}"`).length - 1, 1);
      assert.equal(revealed.body.split(`href="/items/${w.closedDecision}"`).length - 1, 1);
      // Each revealed closed row badges its state and states its closing date.
      for (const id of [w.closedQuestion, w.closedDecision]) {
        const rowElement = revealedRead.page
          .within(revealedWork.element, "data-record-id")
          .find((element) => attrOf(element, "data-record-id") === id);
        assert.ok(rowElement !== undefined, `${id} is revealed by its own record id`);
        const time = revealedRead.page.descendants(rowElement).find((element) => attrOf(element, "data-history-date") !== "");
        assert.ok(time !== undefined || revealedRead.page.within(rowElement, "data-history-date").length > 0,
          `${id} states its closing date`);
      }
      assert.ok(revealed.body.includes("Closed"), "the closed rows badge their state");
      // The Show done choice stayed off while Show closed is on.
      assert.equal(
        readScopedHistorySwitch(revealedRead.page, revealedRead.section("current-tasks")!.element, "done").enabled,
        false,
      );
      // The Meetings panel still owns its own history alone, and the revealed
      // Work items card keeps its one creation link beside the switch.
      assert.deepEqual(revealedRead.jumpTargetTitles("#meetings"), ["Meetings", "Decisions"]);
      assert.equal(
        revealedWork.link("Add work item")?.href,
        `/new/work-item?client=${w.client}`,
        "the creation link stays in the Work items header once the history is revealed",
      );
      assert.equal(revealedRead.section("decisions")?.link("Add work item"), undefined);
    } finally {
      await app.close();
      restore();
    }
  });

  it("names the separate cards that hold the open work items when no grouped band remains", async () => {
    const restore = clockOn(2026, 12, 18);
    const app = await started(() => new Date(2026, 11, 18, 12, 0, 0));
    const path = `/clients/${IDS.client}`;
    try {
      const w = IDS;
      const explanation = "Open items are listed under Open blockers and Decisions.";
      const page = await send(app.origin, { path });
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const workItems = read.section("work-items");
      assert.ok(workItems !== undefined, "the Work items card is drawn");
      assert.deepEqual(workItems!.guidance, [explanation], "the one explanation names both cards once");
      const showClosed = readScopedHistorySwitch(read.page, workItems!.element, "closed");
      assert.equal(showClosed.label, "Show closed 2");
      assert.equal(showClosed.enabled, false);
      // No nested category band and no closed row is listed before the switch.
      assert.deepEqual(
        read.page.within(workItems!.element, "data-work-group").map((one) => attrOf(one, "data-work-group")),
        [],
        "the Work items card repeats neither separate card as a nested band",
      );
      assert.deepEqual(readHistoryPeriodsIn(read.page, workItems!.element, (one) => one), []);
      assert.ok(!workItems!.rows.some((row) => row.id === w.closedQuestion));
      assert.ok(!workItems!.rows.some((row) => row.id === w.closedDecision));
      // Each open title sits once in its own card.
      const blockers = read.section("open-blockers")!;
      const decisionCard = read.section("decisions")!;
      assert.equal(blockers.row(w.blocker)?.title, "Await finance approval");
      assert.equal(decisionCard.row(w.decision)?.title, "Pricing sheet is out of date");
      assert.equal(page.body.split(`href="/items/${w.blocker}"`).length - 1, 1);
      assert.equal(page.body.split(`href="/items/${w.decision}"`).length - 1, 1);

      // The explanation fills the panel at both widths with the switch off.
      for (const width of [390, 1366]) {
        await browserFixture.withPage({ origin: app.origin, path }, { width, theme: "light" }, async (browserPage) => {
          const panel = browserPage.locator('[data-work-group="work-items"]');
          const toggle = panel.getByRole("switch");
          assert.equal(await toggle.count(), 1, `${width}px: the one switch is drawn`);
          assert.equal(await toggle.isVisible(), true, `${width}px: the switch is visible`);
          assert.equal(await toggle.getAttribute("aria-checked"), "false", `${width}px: the switch reads off`);
          const sentence = panel.getByText(explanation, { exact: true });
          assert.equal(await sentence.count(), 1, `${width}px: the complete explanation is printed once`);
          await sentence.scrollIntoViewIfNeeded();
          const measured = await sentence.evaluate((element) => {
            const fragments: number[][] = [];
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
              if ((node.textContent ?? "").trim() === "") continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              for (const rect of Array.from(range.getClientRects())) {
                if (rect.width > 0 && rect.height > 0) {
                  fragments.push([rect.left, rect.right, rect.top, rect.bottom]);
                }
              }
            }
            return { fragments, viewport: window.innerWidth };
          });
          const bounds = await renderedBox(panel, `${width}px Work items panel`);
          assert.ok(measured.fragments.length > 0, `${width}px: the explanation lays out text fragments`);
          for (const [left, right, top, bottom] of measured.fragments) {
            assert.ok(left >= bounds.left - LAYOUT_EPSILON && right <= bounds.right + LAYOUT_EPSILON,
              `${width}px: an explanation fragment stays inside the panel`);
            assert.ok(top >= bounds.top - LAYOUT_EPSILON && bottom <= bounds.bottom + LAYOUT_EPSILON,
              `${width}px: an explanation fragment stays inside the panel vertically`);
            assert.ok(right <= measured.viewport + LAYOUT_EPSILON, `${width}px: the explanation stays in the viewport`);
          }
          const blockersCard = browserPage.locator('[data-work-group="open-blockers"]');
          await blockersCard.getByRole("link", { name: "Await finance approval", exact: true }).waitFor();
          assert.equal(await blockersCard.getByRole("link", { name: "Await finance approval", exact: true }).count(), 1);
          const decisionsCard = browserPage.locator('[data-work-group="decisions"]');
          assert.equal(await decisionsCard.getByRole("link", { name: "Pricing sheet is out of date", exact: true }).count(), 1);
        });
      }

      // Turning the switch on keeps the explanation once and reveals both closed rows.
      const toggled = await send(app.origin, { method: "POST", path: showClosed.formAction, form: showClosed.fields });
      assert.equal(toggled.status, 303);
      assert.equal(String(toggled.headers.location), path);
      const cookie = cookieOf(toggled);
      const enabled = await send(app.origin, { path, cookie });
      const enabledRead = new ClientPage(enabled.body);
      const enabledWork = enabledRead.section("work-items")!;
      assert.deepEqual(enabledWork.guidance, [explanation], "the explanation stays once while enabled");
      const periods = readHistoryPeriodsIn(enabledRead.page, enabledWork.element, (element) => element);
      assert.deepEqual(periods.map((one) => one.period), ["this-week", "last-week"]);
      const weekTitles = periods[0]!.rows.map((row) => new ClientRow(enabledRead.page, row).title);
      const lastTitles = periods[1]!.rows.map((row) => new ClientRow(enabledRead.page, row).title);
      assert.deepEqual(weekTitles, ["Closed question"]);
      assert.deepEqual(lastTitles, ["Closed decision"]);

      // A stale hide submission with value=2 is refused, and the retry with the
      // switch's own value=0 restores the off state and the explanation.
      const enabledSwitch = readScopedHistorySwitch(enabledRead.page, enabledWork.element, "closed");
      assert.equal(enabledSwitch.enabled, true);
      const stale = await send(app.origin, {
        method: "POST",
        path: enabledSwitch.formAction,
        form: { ...enabledSwitch.fields, value: "2" },
        cookie,
      });
      assert.equal(stale.status, 400);
      assert.ok(stale.body.includes("Choose a valid history preference."), "the refusal names the preference");
      const retried = await send(app.origin, {
        method: "POST",
        path: enabledSwitch.formAction,
        form: enabledSwitch.fields,
        cookie,
      });
      assert.equal(retried.status, 303);
      const off = await send(app.origin, { path, cookie: cookieOf(retried) });
      const offRead = new ClientPage(off.body);
      const offWork = offRead.section("work-items")!;
      assert.equal(readScopedHistorySwitch(offRead.page, offWork.element, "closed").enabled, false);
      assert.ok(!offWork.rows.some((row) => row.id === w.closedQuestion));
      assert.deepEqual(readHistoryPeriodsIn(offRead.page, offWork.element, (one) => one), []);
      assert.deepEqual(offWork.guidance, [explanation]);
    } finally {
      await app.close();
      restore();
    }
  });

  it("keeps Show closed and the one Add work item together in the Work items header at both widths", async () => {
    const restore = clockOn(2026, 12, 18);
    // Seven additional meetings exist in this case only, so the Work items
    // header sits above a long Meetings history on the standard client.
    const dir = seeded();
    const seedDocument = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")) as {
      meetings: Record<string, unknown>[];
      nextIds: { meetings: number };
    };
    for (let index = 2; index <= 8; index += 1) {
      seedDocument.meetings.push({
        id: `meeting-${index}`,
        clientId: "client-1",
        engagementId: "engagement-1",
        title: `Extra meeting ${index}`,
        date: "2026-12-04",
        notes: "",
      });
    }
    seedDocument.nextIds.meetings = 9;
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(seedDocument), "utf8");
    const store = await openStore(dir, { now: () => new Date(2026, 11, 18, 12, 0, 0) });
    const server = await startServer({
      store,
      port: 0,
      routes: { ...registerRoutes(store), ...appRoutes(store, { now: () => new Date(2026, 11, 18, 12, 0, 0) }) } as Routes,
    });
    const path = `/clients/${IDS.client}`;
    try {
      const addHref = `/new/work-item?client=${IDS.client}`;
      for (const theme of ["light", "dark"] as const) {
        for (const width of [390, 1366]) {
          await browserFixture.withPage({ origin: server.origin, path }, { width, theme }, async (view) => {
            const at = `${width}px ${theme}`;
            const header = view.locator('[data-work-group="work-items"] [data-panel-head]');
            await header.scrollIntoViewIfNeeded();
            assert.equal(await header.count(), 1, `${at}: the Work items header is drawn once`);
            const toggle = header.getByRole("switch", { name: "Show closed 2 client Work items" });
            const add = header.getByRole("link", { name: "Add work item", exact: true });
            assert.equal(await toggle.count(), 1, `${at}: the counted switch is in the Work items header`);
            assert.equal(await add.count(), 1, `${at}: the single Add work item is in the Work items header`);
            assert.equal(await add.getAttribute("href"), addHref, `${at}: the link keeps its client scope`);
            assert.equal(await view.locator(`a[href="${addHref}"]`).count(), 1, `${at}: the scoped destination occurs once`);
            const switchBox = await renderedBox(toggle, `${at} switch`);
            const addBox = await renderedBox(add, `${at} add`);
            const headingBox = await renderedBox(header.locator("h2").first(), `${at} heading`);
            assert.ok(switchBox.left <= addBox.left, `${at}: the switch precedes the link`);
            const sameRow = Math.abs(switchBox.top - addBox.top) <= LAYOUT_EPSILON;
            assert.ok(sameRow, `${at}: the switch and the link share one row`);
            assert.ok(
              switchBox.right <= addBox.left + LAYOUT_EPSILON,
              `${at}: the two controls never overlap`,
            );
            const headingCentre = headingBox.top + headingBox.height / 2;
            const controlsCentre = switchBox.top + switchBox.height / 2;
            const headingSameRow = Math.abs(headingCentre - controlsCentre) <= LAYOUT_EPSILON + 2;
            if (width > 760) {
              assert.ok(
                headingSameRow,
                `${at}: the icon, heading and both controls share one row at desktop width (${headingCentre} vs ${controlsCentre})`,
              );
            } else {
              assert.ok(
                headingBox.bottom <= switchBox.top + LAYOUT_EPSILON,
                `${at}: the controls take the row beneath the heading on a phone (${headingBox.bottom} vs ${switchBox.top})`,
              );
            }
            const headerBox = await renderedBox(header, `${at} header`);
            assert.ok(switchBox.left >= headerBox.left - LAYOUT_EPSILON, `${at}: the controls start inside the header gutter`);
            assert.ok(addBox.right <= headerBox.right + LAYOUT_EPSILON, `${at}: the controls end inside the header gutter`);
            assert.ok(addBox.right <= width + LAYOUT_EPSILON, `${at}: the link stays inside the viewport`);
            assert.ok(switchBox.left >= -LAYOUT_EPSILON, `${at}: the switch stays inside the viewport`);
            assert.ok(switchBox.height >= 44 - LAYOUT_EPSILON, `${at}: the switch keeps a 44 px target`);
            assert.ok(addBox.height >= 44 - LAYOUT_EPSILON, `${at}: the link keeps a 44 px target`);
            const focused = await add.evaluate((element) => {
              (element as HTMLElement).focus();
              const style = getComputedStyle(element);
              return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
            });
            assert.equal(focused.outlineStyle, "solid", `${at}: the link shows a visible focus outline`);
            const overflow = await view.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
            assert.ok(overflow <= 0, `${at}: no horizontal page overflow (${overflow})`);
            // The header controls precede the guidance and the eight meetings,
            // and Decisions keeps its row without a creation action.
            const decisions = view.locator('[data-work-group="decisions"]');
            assert.equal(await decisions.getByRole("link", { name: "Add work item" }).count(), 0,
              `${at}: Decisions offers no creation action`);
            assert.equal(await decisions.getByRole("link", { name: "Pricing sheet is out of date", exact: true }).count(), 1,
              `${at}: Decisions keeps its decision row`);
            const meetings = view.locator('[data-panel="meetings"]');
            assert.equal(await meetings.locator("[data-record-id]").count(), 8, `${at}: eight meetings are listed`);
            const headerTop = (await renderedBox(header, `${at} header`)).top;
            const guidance = await view.locator('[data-work-group="work-items"]').getByText(
              "Open items are listed under Open blockers and Decisions.",
              { exact: true },
            ).evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
            const meetingsTop = await meetings.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
            assert.ok(headerTop <= guidance, `${at}: the header precedes the guidance`);
            assert.ok(headerTop < meetingsTop, `${at}: the header precedes the meetings`);

            // Turning Show closed on through its native submission reveals both
            // closed items and keeps the creation link beside the switch.
            const [response] = await Promise.all([
              view.waitForNavigation({ waitUntil: "load" }),
              toggle.click(),
            ]);
            assert.equal(response?.status(), 200, `${at}: the switch returns the same client page`);
            assert.equal(new URL(view.url()).pathname, path, `${at}: the return URL is the client page`);
            const revealed = view.locator('[data-work-group="work-items"] [data-panel-head]');
            assert.equal(await revealed.getByRole("link", { name: "Add work item", exact: true }).count(), 1,
              `${at}: the link stays beside the switch once history is revealed`);
            assert.equal(await revealed.getByRole("switch", { name: /Show closed 2/ }).count(), 1,
              `${at}: the switch stays in the header`);
            const revealedSwitchBox = await renderedBox(
              revealed.getByRole("switch", { name: /Show closed 2/ }),
              `${at} revealed switch`,
            );
            const revealedAddBox = await renderedBox(
              revealed.getByRole("link", { name: "Add work item", exact: true }),
              `${at} revealed add`,
            );
            assert.ok(
              Math.abs(revealedSwitchBox.top - revealedAddBox.top) <= LAYOUT_EPSILON,
              `${at}: the revealed switch and link still share one row (${revealedSwitchBox.top} vs ${revealedAddBox.top})`,
            );
            assert.ok(
              revealedSwitchBox.right <= revealedAddBox.left + LAYOUT_EPSILON,
              `${at}: the revealed controls never overlap`,
            );
            const workPanel = view.locator('[data-work-group="work-items"]');
            assert.equal(await workPanel.getByRole("link", { name: "Closed question", exact: true }).count(), 1,
              `${at}: the closed question is revealed`);
            assert.equal(await workPanel.getByRole("link", { name: "Closed decision", exact: true }).count(), 1,
              `${at}: the closed decision is revealed`);
            // Following the link opens the client's own work item chooser.
            await view.locator('[data-work-group="work-items"] [data-panel-head]')
              .getByRole("link", { name: "Add work item", exact: true })
              .click();
            await view.waitForLoadState("load");
            assert.equal(new URL(view.url()).pathname, "/new/work-item", `${at}: the link leaves for the chooser`);
            assert.equal(new URL(view.url()).searchParams.get("client"), IDS.client, `${at}: the chooser keeps the client scope`);
          });
        }
      }
    } finally {
      await server.close();
      await store.close();
      restore();
    }
  });

  it("refuses a blank Title with JavaScript disabled and leaves the corrected blocker under Open blockers", async () => {
    const restore = clockOn(2026, 12, 18);
    const app = await started(() => new Date(2026, 11, 18, 12, 0, 0), "Review access");
    const path = `/clients/${IDS.client}`;
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(new URL(path, app.origin).href, { waitUntil: "load" });
        const initial = new ClientPage(await page.content());
        const questionGroup = initial
          .categoriesIn(initial.section("work-items"))
          .find((group) => group.key === "open-questions");
        assert.ok(questionGroup !== undefined, "the sole open question is listed under Open questions");
        const editHref = questionGroup!.row("item-1")?.editHref ?? "";
        assert.notEqual(editHref, "", "the question row offers its own edit destination");

        await page.goto(new URL(editHref, app.origin).href, { waitUntil: "load" });
        await page.locator('select[name="kind"]').selectOption("blocker");
        await page.locator('input[name="title"]').fill("   ");
        const [refused] = await Promise.all([
          page.waitForNavigation({ waitUntil: "load" }),
          page.getByRole("button", { name: "Save work item" }).click(),
        ]);
        assert.equal(refused?.status(), 400);
        assert.ok((await page.content()).includes("Title is required"), "the page states the missing title");

        await page.locator('input[name="title"]').fill("Review access");
        const [saved] = await Promise.all([
          page.waitForNavigation({ waitUntil: "load" }),
          page.getByRole("button", { name: "Save work item" }).click(),
        ]);
        assert.equal(saved?.status(), 200, "the corrected save returns to a served page");
      } finally {
        await context.close();
      }
      const after = await send(app.origin, { path });
      assert.equal(after.status, 200);
      const read = new ClientPage(after.body);
      const workItems = read.section("work-items")!;
      const blockersCard = read.section("open-blockers")!;
      assert.equal(blockersCard.row("item-1")?.title, "Review access");
      assert.equal(after.body.split('href="/items/item-1"').length - 1, 1, "Review access is listed once");
      assert.deepEqual(read.categoriesIn(workItems).map((group) => group.key), [], "no question group remains");
      assert.deepEqual(workItems.guidance, ["Open items are listed under Open blockers."]);
      assert.equal(readScopedHistorySwitch(read.page, workItems.element, "closed").label, "Show closed 0");
    } finally {
      await browser.close();
      await app.close();
      restore();
    }
  });

  it("moves the sole question to Decisions when its Kind changes twice before saving", async () => {
    const restore = clockOn(2026, 12, 18);
    const app = await started(() => new Date(2026, 11, 18, 12, 0, 0), "Choose supplier");
    const path = `/clients/${IDS.client}`;
    try {
      let editHref = "";
      await browserFixture.withPage({ origin: app.origin, path }, { width: 1366, theme: "light" }, async (page) => {
        const initial = new ClientPage(await page.content());
        const workItems = initial.section("work-items")!;
        assert.deepEqual(initial.categoriesIn(workItems).map((group) => group.key), ["open-questions"]);
        const groups = initial.categoriesIn(workItems);
        assert.equal(groups[0]!.row("item-1")?.title, "Choose supplier");
        assert.equal(initial.guidance.includes("Open items are listed under Decisions."), false);
        assert.equal(readScopedHistorySwitch(initial.page, workItems.element, "closed").enabled, false);
        editHref = groups[0]!.row("item-1")?.editHref ?? "";
        assert.notEqual(editHref, "");

        await page.goto(new URL(editHref, app.origin).href, { waitUntil: "load" });
        const kind = page.locator('select[name="kind"]');
        await kind.selectOption("blocker");
        await kind.selectOption("decision");
        await Promise.all([
          page.waitForNavigation({ waitUntil: "load" }),
          page.getByRole("button", { name: "Save work item" }).click(),
        ]);
      });
      const after = await send(app.origin, { path });
      assert.equal(after.status, 200);
      const read = new ClientPage(after.body);
      const decisionsCard = read.section("decisions")!;
      assert.equal(decisionsCard.row("item-1")?.title, "Choose supplier");
      assert.equal(read.section("open-blockers"), undefined, "the Open blockers card is absent");
      const workItems = read.section("work-items")!;
      assert.deepEqual(read.categoriesIn(workItems).map((group) => group.key), [], "the question band is gone");
      assert.deepEqual(workItems.guidance, ["Open items are listed under Decisions."]);
    } finally {
      await app.close();
      restore();
    }
  });
});
