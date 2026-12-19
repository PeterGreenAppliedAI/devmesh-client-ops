/**
 * Remembered Show done and Show closed on the engagement detail page, end to
 * end over real loopback HTTP: the engagement's work without a project and each
 * visible project's own lists keep separate scopes, each family draws its own
 * counted switch and reveals its finished rows under their own periods, while
 * the engagement tally counts the whole selection once.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type Routes } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { attrOf, type Page, type PageElement } from "./page-reader.ts";
import { readRecord, type RecordRow } from "./record-page.ts";
import {
  readHistoryPeriodsIn,
  readScopedHistorySwitch,
  type HistoryPeriodReading,
} from "./history-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "engagement-history-"));
  roots.push(dir);
  return dir;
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

function localNoon(year: number, month: number, day: number): () => Date {
  const at = new Date(year, month - 1, day, 12, 0, 0, 0);
  return () => at;
}

const CLIENT = {
  id: "client-1",
  name: "Northwind Advisory",
  background: "",
  contacts: "",
  stakeholders: "",
  requirements: "",
  objectives: "",
};
const ENGAGEMENT = {
  id: "engagement-1",
  clientId: "client-1",
  name: "Discovery",
  objectives: "",
  status: "active",
};
const SIBLING_ENGAGEMENT = {
  id: "engagement-2",
  clientId: "client-1",
  name: "Delivery",
  objectives: "",
  status: "active",
};

function projectDoc(id: string, name: string, engagementId = "engagement-1"): Record<string, unknown> {
  return { id, engagementId, name, objectives: "", status: "planned" };
}

function taskDoc(
  id: string,
  title: string,
  status: string,
  projectId: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    ...(projectId === undefined ? {} : { projectId }),
    title,
    status,
    priority: "normal",
    owner: "",
    context: "",
    ...extra,
  };
}

function itemDoc(
  id: string,
  title: string,
  state: string,
  projectId: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    ...(projectId === undefined ? {} : { projectId }),
    kind: "question",
    title,
    context: "",
    state,
    ...extra,
  };
}

async function seeded(
  projects: Record<string, unknown>[],
  tasks: Record<string, unknown>[],
  items: Record<string, unknown>[],
): Promise<string> {
  const directory = tempDir();
  writeFileSync(
    join(directory, "workspace.json"),
    JSON.stringify({
      schemaVersion: 6,
      clients: [CLIENT],
      engagements: [ENGAGEMENT, SIBLING_ENGAGEMENT],
      projects,
      tasks,
      items,
      meetings: [],
      activity: [],
      nextActivityId: 1,
      transcripts: [],
      nextIds: { clients: 2, engagements: 3, projects: 20, tasks: 20, items: 20, meetings: 1 },
    }),
    "utf8",
  );
  return directory;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function started(directory: string, clock: () => Date): Promise<Running> {
  const store = await openStore(directory, { now: clock });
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

/** The periods under one family section, each with its revealed rows. */
function periodsOf(
  page: Page,
  family: PageElement,
  rows: readonly RecordRow[],
): readonly HistoryPeriodReading<RecordRow>[] {
  return readHistoryPeriodsIn(page, family, (element) => {
    const id = attrOf(element, "data-record-id");
    const found = rows.find((row) => row.id === id);
    assert.ok(found !== undefined, `the revealed row ${id} was read from the record page`);
    return found;
  });
}

/** One family section by its marked work-family key within a scope. */
function familyIn(scope: PageElement, key: "tasks" | "work-items"): PageElement {
  const found = scope.children.filter((child) => attrOf(child, "data-work-family") === key);
  assert.equal(found.length, 1, `the scope draws one ${key} family`);
  return found[0];
}

describe("Engagement page: remembered Show done and Show closed at 18 December 2026", () => {
  it("D1: keeps a switch per family and reveals each finished task in its own scope", async () => {
    const directory = await seeded(
      [projectDoc("project-1", "Prototype"), projectDoc("project-2", "Launch")],
      [
        taskDoc("task-1", "Undated done engagement task", "done", undefined),
        taskDoc("task-2", "Open prototype task", "open", "project-1"),
        taskDoc("task-3", "Done prototype task", "done", "project-1", { finishedOn: "2026-12-17" }),
        taskDoc("task-4", "Done launch task", "done", "project-2", { finishedOn: "2026-12-10" }),
      ],
      [],
    );
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const initial = await send(app.origin, { path: "/engagements/engagement-1" });
      assert.equal(initial.status, 200);
      const record = readRecord(initial.body);
      const work = record.section("Work");
      // Only the open task is listed on arrival.
      assert.deepEqual(
        record.activeRows(work.element).map((row) => row.title),
        ["Open prototype task"],
        "only the open task row is listed",
      );
      assert.deepEqual(
        record.activeRows(work.element).map((row) => [row.detailHref, row.editHref]),
        [["/tasks/task-2", "/tasks/task-2/edit"]],
        "the active row keeps both destinations",
      );
      assert.deepEqual(record.revealedRows(work.element), [], "no finished row shows while the switches are off");
      // The engagement tally stays inclusive of the finished rows.
      const tally = record.tally(work.element);
      assert.deepEqual(
        tally.pairs.map((pair) => [pair.count, pair.label]),
        [[1, "Open"], [0, "In progress"], [0, "Waiting"], [3, "Done"]],
        "the engagement tally counts the complete eligible selection once",
      );
      assert.equal(tally.openItems, "0 open work items");
      // Each populated scope draws its own off Show done switch counting 1.
      const projectless = familyIn(work.element, "tasks");
      assert.deepEqual(record.quantities(projectless), [1], "the projectless heading keeps its own quantity");
      const projectOneRow = record.projectGroup(work.element, "project-1");
      const projectOneTasks = familyIn(projectOneRow.element, "tasks");
      assert.deepEqual(record.quantities(projectOneTasks), [2], "the project heading totals its eligible tasks");
      const projectTwoTasks = familyIn(record.projectGroup(work.element, "project-2").element, "tasks");
      for (const family of [projectless, projectOneTasks, projectTwoTasks]) {
        const doneSwitch = readScopedHistorySwitch(record.page, family, "done");
        assert.equal(doneSwitch.label, "Show done 1", "the done subset is counted behind the switch");
        assert.equal(doneSwitch.enabled, false, "Show done starts off");
        assert.equal(doneSwitch.formAction, "/preferences/history");
        assert.equal(doneSwitch.fields["returnTo"], "/engagements/engagement-1", "the switch returns to the engagement");
      }

      const shown = await send(app.origin, {
        path: "/engagements/engagement-1",
        cookie: "devmesh_show_done=1",
      });
      const shownRead = readRecord(shown.body);
      const shownWork = shownRead.section("Work");
      const shownProjectless = familyIn(shownWork.element, "tasks");
      const shownOne = familyIn(shownRead.projectGroup(shownWork.element, "project-1").element, "tasks");
      const shownTwo = familyIn(shownRead.projectGroup(shownWork.element, "project-2").element, "tasks");
      for (const family of [shownProjectless, shownOne, shownTwo]) {
        assert.equal(readScopedHistorySwitch(shownRead.page, family, "done").enabled, true);
      }
      const projectlessPeriods = periodsOf(shownRead.page, shownProjectless, shownRead.revealedRows(shownProjectless));
      assert.deepEqual(projectlessPeriods.map((period) => period.period), ["earlier"], "the undated task is Earlier");
      assert.deepEqual(projectlessPeriods[0]!.rows.map((row) => row.id), ["task-1"]);
      const onePeriods = periodsOf(shownRead.page, shownOne, shownRead.revealedRows(shownOne));
      assert.deepEqual(onePeriods.map((period) => period.period), ["this-week"], "17 December 2026 is This week");
      assert.deepEqual(onePeriods[0]!.rows.map((row) => row.id), ["task-3"]);
      const twoPeriods = periodsOf(shownRead.page, shownTwo, shownRead.revealedRows(shownTwo));
      assert.deepEqual(twoPeriods.map((period) => period.period), ["last-week"], "10 December 2026 is Last week");
      assert.deepEqual(twoPeriods[0]!.rows.map((row) => row.id), ["task-4"]);
      // Each revealed task keeps its own destinations, once in its own scope.
      for (const [family, id] of [[shownProjectless, "task-1"], [shownOne, "task-3"], [shownTwo, "task-4"]] as const) {
        const revealed = shownRead.revealedRows(family);
        assert.deepEqual(revealed.map((row) => [row.detailHref, row.editHref]), [[`/tasks/${id}`, `/tasks/${id}/edit`]]);
        assert.ok(shownRead.activeRows(family).every((row) => row.id !== id), `${id} is revealed, not active`);
      }
      // The tally stays inclusive once the histories are open.
      assert.deepEqual(
        shownRead.tally(shownWork.element).pairs.map((pair) => [pair.count, pair.label]),
        [[1, "Open"], [0, "In progress"], [0, "Waiting"], [3, "Done"]],
      );
    } finally {
      await app.close();
    }
  });

  it("D2: counts closed work per scope, reveals the projectless question and collapses the November group", async () => {
    const directory = await seeded(
      [projectDoc("project-1", "Prototype")],
      [],
      [
        itemDoc("item-4", "Open engagement blocker", "open", undefined, { kind: "blocker" }),
        itemDoc("item-1", "Closed engagement question", "closed", undefined, { finishedOn: "2026-12-17" }),
        itemDoc("item-2", "Closed prototype decision", "closed", "project-1", {
          kind: "decision",
          finishedOn: "2026-11-20",
        }),
        itemDoc("item-3", "Closed launch question", "closed", undefined, { archived: true }),
      ],
    );
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const initial = await send(app.origin, { path: "/engagements/engagement-1" });
      assert.equal(initial.status, 200);
      const record = readRecord(initial.body);
      const work = record.section("Work");
      assert.match(record.tally(work.element).openItems, /^1 open work item$/);
      const projectless = familyIn(work.element, "work-items");
      const projectOne = familyIn(record.projectGroup(work.element, "project-1").element, "work-items");
      const projectlessSwitch = readScopedHistorySwitch(record.page, projectless, "closed");
      const projectOneSwitch = readScopedHistorySwitch(record.page, projectOne, "closed");
      assert.equal(projectlessSwitch.label, "Show closed 1", "the archived sibling item is excluded from the count");
      assert.equal(projectOneSwitch.label, "Show closed 1");
      assert.deepEqual(record.quantities(projectless), [2], "the projectless heading totals its eligible items");
      assert.equal(record.page.withAttr("data-history-switch").filter((one) => attrOf(one, "data-history-switch") === "done").length, 0, "no task family exists, so no Show done switch is drawn");

      const shown = await send(app.origin, {
        path: "/engagements/engagement-1",
        cookie: "devmesh_show_closed=1",
      });
      const shownRead = readRecord(shown.body);
      const shownWork = shownRead.section("Work");
      assert.equal(
        shownRead.page.withAttr("data-work-family").filter((one) => attrOf(one, "data-work-family") === "tasks").length,
        0,
        "a scope with no eligible task keeps no task family",
      );
      const shownProjectless = familyIn(shownWork.element, "work-items");
      const shownOne = familyIn(shownRead.projectGroup(shownWork.element, "project-1").element, "work-items");
      const projectlessPeriods = periodsOf(shownRead.page, shownProjectless, shownRead.revealedRows(shownProjectless));
      assert.deepEqual(projectlessPeriods.map((period) => period.period), ["this-week"]);
      assert.deepEqual(projectlessPeriods[0]!.rows.map((row) => row.id), ["item-1"]);
      assert.deepEqual(shownRead.activeRows(shownProjectless).map((row) => row.id), ["item-4"], "the open blocker stays in the active list");
      assert.equal(projectlessPeriods[0]!.rows[0]!.editHref, "/items/item-1/edit");
      const onePeriods = periodsOf(shownRead.page, shownOne, shownRead.revealedRows(shownOne));
      assert.deepEqual(onePeriods.map((period) => period.period), ["2026-11"], "20 November is its own month group");
      assert.equal(onePeriods[0]!.open, false, "the month group starts collapsed");
      assert.ok(onePeriods[0]!.summary.includes("November"), "the group names November");
      assert.ok(onePeriods[0]!.summary.includes("1 closed"), "the group counts one closed row");
      assert.equal(onePeriods[0]!.rows[0]!.editHref, "/items/item-2/edit");
      assert.ok(!shown.body.includes("Closed launch question"), "the archived item stays out of the reveal");
    } finally {
      await app.close();
    }
  });
});
