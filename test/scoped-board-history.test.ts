/**
 * Finished work on the scoped task boards: the three active lanes, the counted
 * Show done switch beside the scope picker, and the grouped finished cards the
 * remembered preference reveals beneath them. Every value is read through the
 * shared board reader and the history readers, so a card, its badge and its
 * dates are the ones a person meets.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore, type Store } from "../src/store.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { renderBoardFragment } from "../src/kanban-pages.ts";
import { selectKanban } from "../src/kanban.ts";
import {
  cardOfId,
  historyPeriodOf,
  laneOfKind,
  laneTaskIds,
  readKanban,
  type KanbanPage,
} from "./kanban-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scoped-board-history-"));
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

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly form?: Record<string, string>;
  readonly cookie?: string;
}

/** Send a request to the running server with an optional cookie header. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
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

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start one real server over an on-disk store on an ephemeral port. */
async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** The Set-Cookie preference cookie one submission writes, as a request header. */
function preferenceCookie(reply: Reply): string {
  const written = reply.headers["set-cookie"];
  const first = Array.isArray(written) ? written[0] : written;
  assert.ok(first !== undefined, "the preference submission writes its cookie");
  return String(first).split(";")[0] ?? "";
}

/** Submit the preference form the page renders, the way a browser does. */
async function submitPreference(origin: string, board: KanbanPage, value: "1" | "0"): Promise<Reply> {
  const fields = board.showDone!.fields;
  assert.equal(fields["kind"], "done", "the switch submits the done preference");
  return await send(origin, {
    method: "POST",
    path: board.showDone!.formAction,
    form: { ...fields, value },
  });
}

interface TaskInput {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly title: string;
  readonly status: "open" | "in_progress" | "waiting" | "done";
  readonly owner?: string;
  readonly dueDate?: string;
}

describe("finished cards on the scoped task boards", () => {
  it("D1 and D2: reveals a project's finished cards, then moves one back into an active lane", async () => {
    let restore = clockOn(2026, 11, 20);
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Retainer" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Website Refresh" });
      const sibling = await server.store.createProject({ engagementId: engagement.id, name: "Sibling" });
      const task3 = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Finished last month",
        status: "done",
        owner: "Bo",
        dueDate: "2026-11-25",
      });
      restore();
      restore = clockOn(2026, 12, 17);
      const task2 = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Finished this week",
        status: "done",
        owner: "Sam Rivera",
        dueDate: "2026-12-18",
      });
      restore();
      restore = clockOn(2026, 12, 18);
      const task1 = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Open task",
        status: "open",
      });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: sibling.id,
        title: "Sibling finished",
        status: "done",
      });

      const path = `/projects/${project.id}/kanban`;
      const off = readKanban((await send(server.origin, { path })).body);
      assert.equal(off.summary, "3 tasks across 1 client", "the total counts every task of the scope");
      assert.deepEqual(off.lanes.map((lane) => lane.name), ["Open", "In progress", "Waiting"], "three active lanes stay in place");
      assert.deepEqual(off.lanes.map((lane) => lane.count), [1, 0, 0], "the empty active lanes keep their zero");
      assert.deepEqual(laneOfKind(off, "open")?.cards.map((card) => card.id), [task1.id], "task-1 is the sole active card");
      assert.equal(off.showDone?.enabled, false, "Show done starts off");
      assert.equal(off.showDone?.count, "2", "the switch counts the project's finished cards");
      assert.equal(off.showDone?.fields["returnTo"], path, "the switch returns to its own board");
      assert.deepEqual(off.historyPeriods, [], "no finished card is revealed while the switch is off");

      const submitted = await submitPreference(server.origin, off, "1");
      assert.equal(submitted.status, 303, "the preference submission redirects");
      assert.equal(String(submitted.headers.location ?? ""), path, "it returns to the board it was submitted from");
      const cookie = preferenceCookie(submitted);

      const on = readKanban((await send(server.origin, { path, cookie })).body);
      assert.equal(on.showDone?.enabled, true, "the remembered choice turns the switch on");
      const thisWeek = historyPeriodOf(on, "this-week");
      assert.ok(thisWeek !== undefined, "this week's finished group is revealed");
      assert.equal(thisWeek!.open, true, "this week opens on arrival");
      assert.deepEqual(thisWeek!.cards.map((card) => card.id), [task2.id], "task-2 is this week's sole card");
      const card2 = cardOfId(on, task2.id)!;
      assert.equal(card2.status.label, "Done", "the finished card states Done");
      assert.equal(card2.status.tone, "success", "the Done badge carries its success tone");
      assert.equal(card2.finished.text, "Finished on Thu 17 Dec 2026", "the completion line names the stored day");
      assert.equal(card2.finished.day, "2026-12-17", "the completion day stays machine readable");
      assert.equal(card2.date, "Due Fri 18 Dec 2026", "the due line stays separate from the completion line");
      assert.equal(card2.owner, "Sam Rivera", "the owner stays on the finished card");
      assert.equal(card2.href, `/tasks/${task2.id}`, "the title links to the task detail page");
      assert.equal(card2.options?.summary, "Task options", "the finished card keeps its one options disclosure");
      assert.equal(card2.move?.selected, "done", "the move form starts on the card's own status");
      assert.equal(card2.move?.hidden.size, 6, "the move form keeps all six hidden fields");
      assert.equal(card2.move?.hidden.get("scopeKind"), "project", "the form names the original board scope");
      assert.equal(card2.move?.hidden.get("scopeId"), project.id, "the form names the original scope record");
      assert.deepEqual(card2.move?.options.map((option) => option.value), ["open", "in_progress", "waiting", "done"]);
      assert.equal(card2.move?.label, "Move to", "the status select stays labelled");
      assert.equal(card2.move?.labelledby, card2.titleId, "the form is named by the card's own title");
      const november = historyPeriodOf(on, "2026-11");
      assert.ok(november !== undefined, "November's finished group is revealed");
      assert.equal(november!.open, false, "the month stays collapsed");
      assert.ok(november!.summary.includes("November"), "the period names its month");
      assert.ok(november!.summary.includes("1 done"), "the period states its counted finished word");
      assert.deepEqual(november!.cards.map((card) => card.id), [task3.id], "task-3 is November's sole card");
      const card3 = cardOfId(on, task3.id)!;
      assert.equal(card3.finished.text, "Finished on Fri 20 Nov 2026", "task-3 states its own completion day");
      assert.equal(card3.move?.selected, "done", "task-3's form starts on Done");
      assert.notEqual(card2.titleId, card3.titleId, "each finished card's label id is unique");
      assert.equal(on.picker, "Scope: Project \u00b7 Website Refresh", "the scope picker still names the scope");

      // D2: move task-3 from November back to Waiting through its own form.
      const move = card3.move!;
      const moved = await send(server.origin, {
        method: "POST",
        path: move.action,
        cookie,
        form: { ...Object.fromEntries(move.hidden), status: "waiting" },
      });
      assert.equal(moved.status, 303, "the movement redirects to its scope board");
      assert.equal(String(moved.headers.location ?? ""), path, "the movement returns to the board");
      const after = readKanban((await send(server.origin, { path, cookie })).body);
      assert.equal(after.showDone?.enabled, true, "the remembered preference stays on");
      assert.equal(after.showDone?.count, "1", "the switch now counts the remaining finished card");
      assert.deepEqual(laneTaskIds(after, "Waiting"), [task3.id], "task-3 moved into Waiting");
      assert.deepEqual(
        after.historyPeriods.flatMap((period) => period.cards.map((card) => card.id)),
        [task2.id],
        "task-2 is the remaining finished card",
      );
      const stored = server.store.snapshot().tasks.find((task) => task.id === task3.id)!;
      assert.equal(stored.status, "waiting", "the stored task moved to waiting");
      assert.equal(stored.projectId, project.id, "the stored task keeps its project");
      assert.equal(stored.owner, "Bo", "the stored task keeps its owner");
      assert.equal(stored.dueDate, "2026-11-25", "the stored task keeps its due date");
      assert.equal(stored.finishedOn, undefined, "a moved-out task drops its stored completion date");
    } finally {
      await server.close();
      restore();
    }
  });

  it("D3: counts the client's full finished history and keeps the switch across scope navigation", async () => {
    const restore = clockOn(2026, 12, 18);
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Client-1" });
      const engagement1 = await server.store.createEngagement({ clientId: client.id, name: "Engagement-1" });
      const engagement2 = await server.store.createEngagement({ clientId: client.id, name: "Engagement-2" });
      const archived = await server.store.createProject({ engagementId: engagement1.id, name: "Archived project" });
      await server.store.setArchived("project", archived.id, true);
      const finished1 = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement1.id,
        title: "Engagement-1 finished",
        status: "done",
      });
      const finished2 = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement2.id,
        title: "Engagement-2 finished",
        status: "done",
      });
      await server.store.createTask({
        clientId: client.id,
        engagementId: engagement1.id,
        projectId: archived.id,
        title: "Archived project finished",
        status: "done",
      });

      const clientPath = `/clients/${client.id}/kanban`;
      const clientBoard = readKanban(
        (await send(server.origin, { path: clientPath, cookie: "devmesh_show_done=1" })).body,
      );
      assert.equal(clientBoard.showDone?.enabled, true, "the remembered switch is on");
      assert.equal(
        clientBoard.showDone?.count,
        "2",
        "the client's finished count excludes the archived project's hidden task",
      );
      const revealed = clientBoard.historyPeriods.flatMap((period) => period.cards.map((card) => card.id));
      assert.deepEqual([...revealed].sort(), [finished1.id, finished2.id].sort(), "the client board reveals both finished cards");
      // Following the first engagement's own scope link keeps the preference.
      const engageLink = clientBoard.scopes.find(
        (scope) => scope.href === `/engagements/${engagement1.id}/kanban`,
      );
      assert.ok(engageLink !== undefined, "the client board links the engagement's own scope");
      const engagementBoard = readKanban(
        (await send(server.origin, { path: engageLink!.href, cookie: "devmesh_show_done=1" })).body,
      );
      assert.equal(engagementBoard.showDone?.enabled, true, "the engagement board keeps the switch on");
      assert.equal(engagementBoard.showDone?.count, "1", "the engagement counts only its own finished task");
      const engagementCards = engagementBoard.historyPeriods.flatMap((period) => period.cards);
      assert.deepEqual(engagementCards.map((card) => card.id), [finished1.id], "its revealed card is its own task");
      assert.equal(engagementCards[0]!.href, `/tasks/${finished1.id}`, "the revealed card links to that engagement's task");
    } finally {
      await server.close();
      restore();
    }
  });

  it("keeps undated history, duplicate titles and the fragment's option to suppress its switch", async () => {
    const restore = clockOn(2026, 12, 18);
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Engagement" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Project" });
      const dated = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Same title",
        status: "done",
      });
      const undated = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Same title",
        status: "done",
      });

      // A legacy finished task can reach the board without a stored completion
      // day: it reads under Earlier with an explicit "not recorded" line.
      const stored = server.store.snapshot();
      const undatedTask = stored.tasks.find((task) => task.id === undated.id)!;
      const legacyTask = { ...undatedTask };
      delete (legacyTask as { finishedOn?: string }).finishedOn;
      const snapshot = {
        ...stored,
        tasks: stored.tasks.map((task) => (task.id === undated.id ? legacyTask : task)),
      };
      const scopedBoard = selectKanban(snapshot, { kind: "project", id: project.id });
      const fragment = renderBoardFragment(scopedBoard, snapshot, "2026-12-18", { showDone: true });
      assert.ok(fragment.includes("Finish date not recorded"), "an undated finished card states no invented date");
      const board = readKanban(`<main>${fragment}</main>`);
      const periods = board.historyPeriods;
      const keys = periods.map((period) => period.period);
      assert.ok(keys.includes("earlier"), `the undated finished task is grouped under Earlier, got ${keys.join(",")}`);
      const earlier = periods.find((period) => period.period === "earlier")!;
      assert.equal(earlier.cards[0]!.id, undated.id, "the undated card keeps its record");
      assert.equal(earlier.cards[0]!.finished.text, "Finish date not recorded", "an undated card states no invented date");
      const datedCard = cardOfId(board, dated.id)!;
      assert.equal(datedCard.title, "Same title", "duplicate titles stay readable on both cards");
      assert.notEqual(earlier.cards[0]!.titleId, datedCard.titleId, "duplicate titles get their own label ids");

      // A fragment caller may keep the switch out when an enclosing toolbar supplies one.
      const withoutSwitch = renderBoardFragment(scopedBoard, snapshot, "2026-12-18", {
        showDone: true,
        includeSwitch: false,
      });
      assert.ok(!withoutSwitch.includes("data-history-switch"), "the fragment omits its switch when asked");
      assert.ok(withoutSwitch.includes("data-history-period"), "the fragment still reveals the finished cards");
      const defaulted = renderBoardFragment(scopedBoard, snapshot, "2026-12-18", {});
      assert.ok(defaulted.includes("data-history-switch"), "the fragment supplies its switch by default");
      assert.ok(!defaulted.includes("data-history-period"), "showDone defaults to off");
    } finally {
      await server.close();
      restore();
    }
  });
});
