/**
 * Board pages and movement: the protected board views and the exact
 * `POST /tasks/:id/move` endpoint, exercised through the registered HTTP
 * routes against a real on-disk store over loopback.
 *
 * The suite follows the scope links all → client → engagement → project → all,
 * submits the rendered movement controls, checks the four columns (with their
 * explicit empty states and text-plus-class labels), escaping, scope-preserving
 * redirects and a restart, and covers the refusals: a correctable invalid
 * status, an invalid scope or a conflicting identity/scope assertion without a
 * write, a stale archived-scope submission, missing records, guard refusals and
 * a generic save-failure 500 with no success redirect. A save failure is
 * injected through the store's own file-system adapter, never by mocking a
 * module or changing the environment.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  allCardIds,
  boardScope,
  cardOfId,
  boardCardOf,
  boardTokens,
  boardTracksIn,
  cardLayoutOf,
  historyCardLayoutOf,
  historyPeriodOf,
  historyRowLayoutOf,
  historyRowsTracksIn,
  type BoardHistoryPeriod,
  laneCounts,
  laneHeadingOf,
  laneOfKind,
  laneOfTask,
  laneNamed,
  laneTaskIds,
  readKanban,
  submittedValues,
  visitedTitleInks,
} from "./kanban-page.ts";
import {
  browserStyles,
  computedPixel,
  computedStyle,
  LAYOUT_EPSILON,
  renderedBox,
  restingStyle,
  sameComputedColor,
  type BrowserFixture,
  type BrowserPage,
} from "./browser-styles.ts";
import { readDue } from "./collection-page.ts";
import { escapeHtml } from "../src/html.ts";
import { readForm } from "./form-page.ts";
import { registerRoutes } from "../src/index.ts";
import {
  BOARD_STYLE,
  boardPath,
  kanbanRoutes,
  matchKanbanPath,
  renderBoard,
  routeForKanbanPattern,
} from "../src/kanban-pages.ts";
import { startServer } from "../src/server.ts";
import { readShell } from "./shell-page.ts";
import { attrOf, Page, readRadioGroup, visibleText } from "./page-reader.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

/** Run one callback against the live board route at a width and theme. */
async function onBoard<T>(
  origin: string,
  width: number,
  theme: "light" | "dark",
  run: (view: BrowserPage) => Promise<T>,
): Promise<T> {
  return await browserFixture.withPage({ origin, path: "/kanban" }, { width, theme }, run);
}

/** Every visible h1 in a document, as plain text. */
function headingsOf(body: string): string[] {
  return new Page(body).elements.filter((one) => one.tag === "h1").map((one) => visibleText(one));
}

/** The one main landmark's markup. */
function mainOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark closes");
  return body.slice(start, end);
}
import { openStore, type FileSystem, type Snapshot, type Store } from "../src/store.ts";
import type { Task } from "../src/model.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kanban-pages-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start a server over a real on-disk store, on an ephemeral port. */
async function running(directory = tempDir()): Promise<Running> {
  const store = await openStore(directory);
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

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly origin?: string;
  readonly host?: string;
  readonly contentType?: string;
  readonly form?: Record<string, string>;
  readonly cookie?: string;
}

/** Send a request to the running server over loopback HTTP. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  // The canonical Host authority is set explicitly, so the same request is
  // sent on every platform.
  const headers: Record<string, string | number> = {
    host: options.host ?? url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  if (method === "POST") {
    headers["content-type"] = options.contentType ?? "application/x-www-form-urlencoded";
    headers.origin = options.origin ?? base;
  } else if (options.origin !== undefined) {
    headers.origin = options.origin;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: options.path ?? "/",
        headers,
        agent: false,
      },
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

/** Install one fixed system clock for a test, restoring it afterwards. */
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

/** A clock pinned at midday on 2026-07-01, so 2026-06-30 is literally yesterday. */
function fixedClock(): () => Date {
  return () => new Date(2026, 6, 1, 12, 0, 0);
}

/** Follow one redirect from the reply, returning the target's path. */
function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `redirect location must be internal, got ${location}`);
  return location;
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A rendered form as a browser would submit it. */
interface ParsedForm {
  readonly action: string;
  readonly controls: Map<string, string>;
}

function parseForm(document: string): ParsedForm {
  const form = readForm(document);
  assert.notEqual(form.action, "", "the form has an action");
  return {
    action: form.action,
    controls: new Map(form.controls.map((control) => [control.name, control.value])),
  };
}

/**
 * A full hierarchy: a client with an engagement and a project, plus another
 * client whose engagement and project stay empty, so sibling isolation is
 * observable.
 */
async function hierarchy(store: Store) {
  const client = await store.createClient({ name: "Acme <client>" });
  const otherClient = await store.createClient({ name: "Other" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const sibling = await store.createEngagement({ clientId: client.id, name: "Sibling" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Project <one>" });
  const secondProject = await store.createProject({ engagementId: engagement.id, name: "Second" });
  return { client, otherClient, engagement, sibling, project, secondProject };
}

// ---------------------------------------------------------------------------
// Path matching and pure helpers
// ---------------------------------------------------------------------------

describe("board paths", () => {
  it("matches the fixed board patterns and refuses everything else", () => {
    assert.deepEqual(matchKanbanPath("/kanban"), { pattern: "/kanban", id: "" });
    assert.deepEqual(matchKanbanPath("/clients/client-1/kanban"), { pattern: "/clients/:id/kanban", id: "client-1" });
    assert.deepEqual(matchKanbanPath("/engagements/e-1/kanban"), { pattern: "/engagements/:id/kanban", id: "e-1" });
    assert.deepEqual(matchKanbanPath("/projects/p-1/kanban"), { pattern: "/projects/:id/kanban", id: "p-1" });
    assert.deepEqual(matchKanbanPath("/tasks/t-1/move"), { pattern: "/tasks/:id/move", id: "t-1" });
    // The query string is not part of the match.
    assert.deepEqual(matchKanbanPath("/kanban?x=1"), { pattern: "/kanban", id: "" });
    for (const path of [
      "/kanban/",
      "/clients/new/kanban",
      "/clients//kanban",
      "/clients/kanban",
      "/tasks/new/move",
      "/tasks/t-1/edit",
      "/tasks/t-1/move/extra",
      "/items/t-1/move",
      "/meetings/t-1/move",
      "/projects/p-1/board",
    ]) {
      assert.equal(matchKanbanPath(path), null, path);
    }
  });

  it("builds the server path of each validated scope", () => {
    assert.equal(boardPath({ kind: "all" }), "/kanban");
    assert.equal(boardPath({ kind: "client", id: "client 1/a" }), "/clients/client%201%2Fa/kanban");
    assert.equal(boardPath({ kind: "engagement", id: "e-1" }), "/engagements/e-1/kanban");
    assert.equal(boardPath({ kind: "project", id: "p-1" }), "/projects/p-1/kanban");
  });

  it("reflows the lanes and keeps the panel's facts and controls reachable at every width", async () => {
    // A board with one card in Open, one in Waiting and one in Done, so every
    // lane that anchors its panel in a different direction is exercised and the
    // finished card can be revealed as its own period's card.
    const tasks = [
      seedTask("open", "Open one"),
      seedTask("waiting", "Waiting one"),
      seedTask("done", "Done one"),
    ];
    const html = renderBoard(
      { clients: [], engagements: [], projects: [], tasks, items: [], meetings: [] } as unknown as Snapshot,
      { kind: "all" },
    ).html;
    const read = readKanban(html);
    assert.deepEqual(read.lanes.map((lane) => lane.name), ["Open", "In progress", "Waiting"]);
    // Show done reveals the finished task as its own card under a period.
    const revealedHtml = renderBoard(
      { clients: [], engagements: [], projects: [], tasks, items: [], meetings: [] } as unknown as Snapshot,
      { kind: "all" },
      true,
    ).html;
    const revealed = readKanban(revealedHtml);
    assert.deepEqual(revealed.historyPeriods.flatMap((one) => one.cards).map((card) => card.id), [tasks[2]!.id],
      "the finished task is revealed in the board's grouped history");
    assert.deepEqual(revealed.lanes.map((lane) => lane.name), ["Open", "In progress", "Waiting"]);
    const finishedPeriod = revealed.historyPeriods[0]!;
    for (const [width, tracks] of [[1366, 3], [1000, 2], [560, 1]] as const) {
      // The revealed finished card is checked with the same facts and control
      // checks as the active lanes, its period standing in place of the lane,
      // and its period draws its own finished cards on the same columns.
      await browserFixture.withPage({ html: revealedHtml }, { width, theme: "light" }, async (view) => {
        assert.equal((await boardTracksIn(view, `${width}px board`)).length, tracks,
          `${width}px: the board draws ${tracks} column${tracks === 1 ? "" : "s"}`);
        assert.equal((await historyRowsTracksIn(view, finishedPeriod.period)).length, tracks,
          `${width}px: the finished period draws ${tracks} column${tracks === 1 ? "" : "s"}`);
        for (const task of tasks) {
          const at0 = `${width}px / ${task.title}`;
          const layout = task.status === "done"
            ? await historyCardLayoutOf(view, finishedPeriod.period, task.id)
            : await cardLayoutOf(view, task.status, task.id);
          const at = at0;
          // The panel's five facts and its form never grow the card or its lane,
          // and they are all shown with one select and one submit between them.
          assert.equal(layout.cardKeepsHeight, true, `${at}: the card keeps its closed height`);
          assert.equal(layout.laneKeepsHeight, true, `${at}: the lane keeps its closed height`);
          assert.equal(layout.oneSelectAndSubmit, true, `${at}: the form's select and submit are shown`);
          assert.deepEqual(layout.factLabels, ["Client", "Engagement", "Project", "Owner", "Due date"], `${at}: every fact row is labelled`);
          assert.equal(layout.factValues.length, 5, `${at}: every fact row prints a value`);
          assert.equal(layout.closeShown, true, `${at}: the × is offered while the panel is open`);
          assert.ok(layout.panelWidth > 0, `${at}: the panel states its own width`);
          assert.ok(layout.triggerWidth > 0, `${at}: the trigger is rendered`);
          assert.ok(layout.panelWidth !== layout.triggerWidth,
            `${at}: the panel states a width of its own rather than fitting its trigger`);
        }
      });
    }
    // The panel takes no card or lane space in either theme.
    for (const theme of ["light", "dark"] as const) {
      await browserFixture.withPage({ html: revealedHtml }, { width: 1366, theme }, async (view) => {
        for (const task of tasks) {
          const layout = task.status === "done"
            ? await historyCardLayoutOf(view, finishedPeriod.period, task.id)
            : await cardLayoutOf(view, task.status, task.id);
          assert.equal(layout.cardKeepsHeight, true, `${theme}: the card keeps its closed height`);
          assert.equal(layout.laneKeepsHeight, true, `${theme}: the lane keeps its closed height`);
        }
      });
    }
  });

  it("renders the three counted active lanes and one closed picker for an empty workspace", () => {
    const page = renderBoard(
      { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] },
      { kind: "all" },
    );
    // Each lane names its own status in words and its count, and nothing else.
    const board = readKanban(page.html);
    assert.deepEqual(
      board.lanes.map((lane) => [lane.name, lane.count]),
      [["Open", 0], ["In progress", 0], ["Waiting", 0]],
    );
    for (const lane of board.lanes) assert.deepEqual(lane.cards, [], `${lane.name} is empty`);
    // An empty lane is its header alone: no empty sentence, no creation action.
    assert.doesNotMatch(page.html, /empty-state|column-context|No actionable tasks/);
    // The picker is closed and names the board's own scope, with the grouped
    // navigation inside it.
    assert.equal(board.picker, "Scope: All work");
    assert.equal(board.pickerOpen, false);
    assert.deepEqual(board.scopes, [{ label: "All work", href: "/kanban", current: true }]);
    assert.equal(board.addTask, "/new/task");
  });
});

// ---------------------------------------------------------------------------
// The board as an operator reads it: picker, lanes, cards and move forms
// ---------------------------------------------------------------------------

/** A fresh store over HTTP with Growth → Pricing and one open, one waiting task. */
async function growthPricing(server: Running) {
  const growth = await server.store.createClient({ name: "Growth" });
  const pricing = await server.store.createProject({ engagementId: await (async () => {
    const engagement = await server.store.createEngagement({ clientId: growth.id, name: "Growth" });
    return engagement.id;
  })(), name: "Pricing" });
  const open = await server.store.createTask({
    clientId: growth.id,
    engagementId: server.store.snapshot().projects.find((p) => p.id === pricing.id)!.engagementId,
    projectId: pricing.id,
    title: "Open task",
    status: "open",
  });
  const waiting = await server.store.createTask({
    clientId: growth.id,
    engagementId: server.store.snapshot().projects.find((p) => p.id === pricing.id)!.engagementId,
    projectId: pricing.id,
    title: "Waiting task",
    status: "waiting",
  });
  return { growth, pricing, open, waiting };
}

describe("a board read once, the way an operator meets it", () => {
  it("D1: shows Open, In progress, Waiting and Done with displayed counts 1, 0, 1, 0 and names the waiting task", async () => {
    const server = await running();
    try {
      const seeded = await growthPricing(server);
      const reply = await send(server.origin, { path: `/projects/${seeded.pricing.id}/kanban` });
      assert.equal(reply.status, 200);
      const board = readKanban(reply.body);
      assert.deepEqual(
        board.lanes.map((lane) => lane.name),
        ["Open", "In progress", "Waiting"],
      );
      assert.deepEqual(laneCounts(board), [1, 0, 1]);
      assert.equal(board.showDone?.count, "0", "the switch counts the scope's finished cards");
      assert.equal(board.showDone?.enabled, false, "the switch is off by default");
      assert.deepEqual(board.historyPeriods, [], "finished cards stay hidden while the switch is off");
      assert.equal(laneOfTask(board, seeded.waiting.id), "waiting");
      assert.equal(laneOfTask(board, seeded.open.id), "open");
      assert.deepEqual(laneOfKind(board, "waiting")?.cards.map((card) => card.id), [seeded.waiting.id]);
      assert.deepEqual(laneOfKind(board, "in_progress")?.cards, []);
    } finally {
      await server.close();
    }
  });

  it("D2: names the closed picker's scope and marks the project's own choice", async () => {
    const server = await running();
    try {
      const seeded = await growthPricing(server);
      const path = `/projects/${seeded.pricing.id}/kanban`;
      const board = readKanban((await send(server.origin, { path })).body);
      assert.equal(board.picker, "Scope: Project \u00b7 Pricing");
      assert.equal(board.pickerOpen, false);
      const current = board.scopes.filter((scope) => scope.current);
      assert.equal(current.length, 1);
      assert.equal(current[0].label, "Pricing (Growth)");
      assert.equal(current[0].href, path);
      // The whole board is offered and is not the current choice.
      assert.ok(board.scopes.some((scope) => scope.label === "All work" && scope.href === "/kanban" && !scope.current));
    } finally {
      await server.close();
    }
  });

  it("D3: finds the card's own Task options, Open selected and the move form with its scope", async () => {
    const server = await running();
    try {
      const seeded = await growthPricing(server);
      const board = readKanban((await send(server.origin, { path: `/projects/${seeded.pricing.id}/kanban` })).body);
      const card = cardOfId(board, seeded.open.id);
      assert.ok(card !== undefined, "the open task is on the board");
      assert.equal(card.options?.summary, "Task options");
      assert.equal(card.options?.open, false);
      const move = card.move;
      assert.ok(move !== undefined, "the card discloses its own move form");
      assert.equal(move.method, "post");
      assert.equal(move.action, `/tasks/${seeded.open.id}/move`);
      assert.equal(move.hidden.get("scopeKind"), "project");
      assert.equal(move.hidden.get("scopeId"), seeded.pricing.id);
      assert.equal(move.label, "Move to");
      assert.deepEqual(
        move.options.map((option) => option.value),
        ["open", "in_progress", "waiting", "done"],
      );
      assert.equal(move.selected, "open");
      assert.equal(move.submit, "Move");
      // Another card's form cannot satisfy this one: the waiting card selects
      // its own status.
      assert.equal(cardOfId(board, seeded.waiting.id)?.move?.selected, "waiting");
    } finally {
      await server.close();
    }
  });

  it("D1: opens the High card's options beside it without growing the card or its lane", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Call the design lead",
        priority: "high",
        owner: "Sam Rivera",
        dueDate: "2027-01-15",
      });
      await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Second open",
      });
      const document = (await send(server.origin, { path: "/kanban" })).body;
      const board = readKanban(document);
      const high = cardOfId(board, task.id)!;
      // The card is the first in Open and shows its High priority in one word.
      assert.equal(laneNamed(board, "Open")!.cards[0].id, task.id);
      assert.equal(high.priority, "High");
      // The closed card's own reading is unchanged by opening the panel beside
      // it: the title, client, owner and date are the closed face's facts.
      assert.equal(high.title, "Call the design lead");
      assert.equal(high.client, "Acme <client>");
      assert.equal(high.owner, "Sam Rivera");
      assert.equal(high.date, high.date);
      // At 1366 px in the light theme the opened panel floats outside the card's
      // layout: neither its facts nor its form takes a place in the card, and the
      // lane keeps the height its ordinary contents need.
      await onBoard(server.origin, 1366, "light", async (view) => {
        const layout = await cardLayoutOf(view, "open", task.id);
        assert.equal(layout.oneSelectAndSubmit, true, "the move selector and submit are shown");
        assert.equal(layout.cardKeepsHeight, true, "the card keeps its closed height");
        assert.equal(layout.laneKeepsHeight, true, "the lane keeps its closed height");
        assert.equal(layout.closeShown, true, "the close control is shown");
        assert.deepEqual(layout.factLabels, ["Client", "Engagement", "Project", "Owner", "Due date"],
          "the panel prints its five facts in order");
        assert.equal(layout.factValues[0], "Acme <client>");
        assert.equal(layout.factValues[3], "Sam Rivera");
      });
      // The other cards' panels still read as closed and take no space.
      for (const lane of board.lanes) {
        for (const card of lane.cards) {
          assert.equal(card.options?.open, false, "no card arrives open");
        }
      }
    } finally {
      await server.close();
    }
  });

  it("D2: shows the five facts, the three record links and moves the sole task to Waiting", async () => {
    // The board reads the local reference day itself, so the clock is pinned to
    // local noon on 10 Dec 2026 and restored afterwards. 15 Jan 2027 is that
    // Friday five weeks out.
    const restore = withSystemClock(() => new Date(2026, 11, 10, 12, 0, 0));
    try {
      const server = await running();
      try {
        const client = await server.store.createClient({ name: "Acme" });
        const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
        const project = await server.store.createProject({ engagementId: engagement.id, name: "Rollout" });
        const task = await server.store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          projectId: project.id,
          title: "Call the design lead",
          owner: "Sam Rivera",
          priority: "high",
          dueDate: "2027-01-15",
        });
        const board = readKanban((await send(server.origin, { path: "/kanban" })).body);
        const card = cardOfId(board, task.id)!;
        assert.ok(card !== undefined, "the sole task is on the board");
        assert.deepEqual(
          [...card.facts.entries()],
          [
            ["client", "Acme"],
            ["engagement", "Delivery"],
            ["project", "Rollout"],
            ["owner", "Sam Rivera"],
            ["due-date", "Fri 15 Jan 2027"],
          ],
          "the panel prints its five facts in order",
        );
        assert.equal(card.factLinks.get("client"), `/clients/${client.id}`);
        assert.equal(card.factLinks.get("engagement"), `/engagements/${engagement.id}`);
        assert.equal(card.factLinks.get("project"), `/projects/${project.id}`);
        assert.equal(card.factLinks.get("owner"), "", "the owner is plain text");
        const move = card.move!;
        assert.ok(move !== undefined, "the card offers its move form");
        assert.deepEqual(
          move.options.map((option) => option.label),
          ["Open", "In progress", "Waiting", "Done"],
          "the status select offers the four statuses in board order",
        );
        assert.equal(move.selected, "open", "the status the card holds is the chosen one");
        assert.equal(move.label, "Move to");
        assert.equal(move.submit, "Move");
        // Submit the form the page rendered, with its own method, action, hidden
        // values and the Waiting value read from the offered option.
        const waiting = move.options.find((option) => option.label === "Waiting")!;
        const submitted = { ...submittedValues(move), status: waiting.value };
        const reply = await send(server.origin, { method: move.method.toUpperCase(), path: move.action, form: submitted });
        assert.equal(reply.status, 303);
        const location = redirectTarget(reply);
        assert.equal(location, "/kanban");
        const after = readKanban((await send(server.origin, { path: location })).body);
        assert.deepEqual(laneCounts(after), [0, 0, 1], "the three active counts follow the move");
        assert.deepEqual(laneTaskIds(after, "Waiting"), [task.id], "the task appears once in Waiting");
        assert.equal(cardOfId(after, task.id)!.title, "Call the design lead");
      } finally {
        await server.close();
      }
    } finally {
      restore();
    }
  });

  it("D1 and D2: opens one Kanban introduction with the sole task's lanes, card and move", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the brief",
        priority: "low",
      });
      const reply = await send(server.origin, { path: "/kanban" });
      assert.equal(reply.status, 200);
      const page = new Page(reply.body);
      // The introduction is the one region holding the page's own main heading.
      // It reads as one compact group: the illustrated heading with its counted
      // summary, then the shared control row carrying the Task view switch and
      // the document's sole Add task action.
      const intro = page
        .withAttr("data-board-intro")
        .find((element) => page.descendants(element).some((one) => one.tag === "h1"));
      assert.ok(intro !== undefined, "the board entry opens on its own introduction");
      const heading = page.descendants(intro).find((one) => one.tag === "h1");
      assert.equal(visibleText(heading), "Kanban", "Kanban heads the introduction");
      const summary = page.within(intro, "data-field").find((one) => attrOf(one, "data-field") === "summary");
      assert.equal(visibleText(summary), "1 task across 1 client", "the count sits in the introduction");
      const artwork = page.within(intro, "data-tasks-illustration");
      assert.equal(artwork.length, 1, "the introduction pairs its heading with the one illustration");
      assert.ok(heading !== undefined && summary !== undefined &&
        page.elements.indexOf(heading) < page.elements.indexOf(summary) &&
        page.elements.indexOf(summary) < page.elements.indexOf(artwork[0]!),
        "the heading and its count are read before the artwork beside them");
      const toolbar = page.withAttr("data-tasks-toolbar")[0];
      assert.ok(toolbar !== undefined && page.inside(toolbar, "data-board-intro"),
        "the control row sits inside the same introduction");
      assert.ok(page.elements.indexOf(toolbar!) > page.elements.indexOf(intro!) &&
        page.elements.indexOf(toolbar!) < page.elements.indexOf(page.withAttr("data-board-header")[0] ?? intro!),
        "the controls follow the heading group and precede the board header");
      const switchGroup = readRadioGroup(page, "Task view");
      assert.ok(switchGroup !== undefined, "the control row offers the Task view switch");
      assert.equal(switchGroup!.selected, "board", "Board is selected on arrival");
      assert.ok(page.inside(page.byId("view-board")!, "data-tasks-toolbar"),
        "the switch is the control row's own");
      const introLinks = page.links(toolbar).map((anchor) => [visibleText(anchor), anchor.href]);
      assert.deepEqual(introLinks, [["Add task", "/new/task"]],
        "the control row holds the one creation action, beside the switch");
      // Exactly one creation action reaches the person on this entry.
      const main = page.elements.find((one) => one.tag === "main");
      assert.deepEqual(
        page.links(main).filter((anchor) => visibleText(anchor) === "Add task").map((anchor) => anchor.href),
        ["/new/task"],
        "exactly one Add task sits in main",
      );
      // The board's own header, its closed scope picker and the lanes follow the
      // introduction.
      const board = readKanban(reply.body);
      assert.equal(board.picker, "Scope: All work");
      assert.equal(board.pickerOpen, false);
      const header = page.withAttr("data-board-header")[0];
      assert.ok(header !== undefined && page.elements.indexOf(header) > page.elements.indexOf(intro!),
        "the board bar follows the introduction");
      const pickerAt = page.elements.indexOf(page.withAttr("data-disclosure").find((one) => attrOf(one, "data-disclosure") === "scope")!);
      assert.ok(pickerAt > page.elements.indexOf(header!), "the scope picker sits inside the board bar");
      // The three active lanes in order with their displayed tallies; the empty In
      // progress lane is its dot, label and trailing zero alone.
      assert.deepEqual(board.lanes.map((lane) => [lane.name, lane.count]),
        [["Open", 1], ["In progress", 0], ["Waiting", 0]]);
      const inProgress = laneOfKind(board, "in_progress")!;
      assert.deepEqual(inProgress.cards, [], "the empty In progress lane holds no card");
      assert.equal(inProgress.name, "In progress");
      assert.equal(inProgress.count, 0);
      // The sole card links its title, prints Low beside one named, native,
      // keyboard-operable options disclosure.
      const card = cardOfId(board, task.id)!;
      assert.equal(card.title, "Draft the brief");
      assert.equal(card.href, `/tasks/${task.id}`);
      assert.equal(card.priority, "Low");
      assert.ok(card.options !== undefined, "the card carries its options disclosure");
      assert.equal(card.options!.open, false, "the disclosure arrives closed");
      const details = page.within(page.within(boardScope(page), "data-record-id").find((one) => attrOf(one, "data-record-id") === task.id), "data-disclosure")
        .find((one) => attrOf(one, "data-disclosure") === "options")!;
      assert.equal(details.tag, "details", "the one disclosure is a native details");
      assert.ok(page.descendants(details).some((one) => one.tag === "summary" && attrOf(one, "aria-label") === "Task options for Draft the brief"),
        "the ellipsis is named for its own task");
      // Move the card through its own offered Waiting value, then re-read the
      // board it redirects to.
      const move = card.move!;
      const waiting = move.options.find((option) => option.label === "Waiting")!;
      const moved = await send(server.origin, {
        method: move.method.toUpperCase(),
        path: move.action,
        form: { ...submittedValues(move), status: waiting.value },
      });
      assert.equal(moved.status, 303);
      const location = redirectTarget(moved);
      assert.equal(location, "/kanban");
      const after = readKanban((await send(server.origin, { path: location })).body);
      assert.deepEqual(laneCounts(after), [0, 0, 1], "the tallies follow the move");
      assert.deepEqual(laneTaskIds(after, "Waiting"), [task.id]);
      assert.equal(cardOfId(after, task.id)!.title, "Draft the brief");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Revealed finished rows: one finished card in each expanded week
// ---------------------------------------------------------------------------

describe("revealed finished rows", () => {
  it("lays one finished card in each expanded week across the period, keeping its tools, dates and Done badge", async () => {
    // The reference day is pinned at midday on 18 December 2026, so the two
    // finished days fall into This week and Last week and the board's own local
    // system day names the same day.
    let now = new Date(2026, 11, 17, 12, 0, 0);
    const restore = withSystemClock(() => now);
    let server: Running | undefined;
    try {
      server = await running();
      const h = await hierarchy(server.store);
      const base = { clientId: h.client.id, engagementId: h.engagement.id };
      // The store stamps each finished task's completion day from its own
      // clock, so the first week's card is finished on the reference week and
      // the second's on the week before it.
      const thisWeek = await server.store.createTask({
        ...base,
        title: "Send the workshop notes",
        status: "done",
        owner: "Sam Rivera",
        priority: "low",
        dueDate: "2026-12-18",
      });
      now = new Date(2026, 11, 10, 12, 0, 0);
      const lastWeek = await server.store.createTask({
        ...base,
        title: "Review the homepage copy",
        status: "done",
        owner: "Sam Rivera",
        priority: "low",
        dueDate: "2026-12-11",
      });
      now = new Date(2026, 11, 18, 12, 0, 0);
      const stored = server.store.snapshot().tasks;
      assert.equal(stored.find((one) => one.id === thisWeek.id)?.finishedOn, "2026-12-17");
      assert.equal(stored.find((one) => one.id === lastWeek.id)?.finishedOn, "2026-12-10");
      const page = await send(server.origin, { path: "/kanban", cookie: "devmesh_show_done=1" });
      const board = readKanban(page.body);
      const revealed = ["this-week", "last-week"].map((key) => historyPeriodOf(board, key));
      assert.equal(revealed.every((one) => one !== undefined), true, "both expanded weeks are revealed");
      const periods = revealed as readonly BoardHistoryPeriod[];
      assert.deepEqual(periods.map((one) => one.open), [true, true], "both week bars open on arrival");
      assert.deepEqual(
        periods.map((one) => one.cards.map((card) => card.id)),
        [[thisWeek.id], [lastWeek.id]],
        "each week holds its own single finished card",
      );
      assert.ok(periods[0]!.summary.includes("1 done"), "the week bar counts its one done card");
      for (const [width, tracks] of [[1366, 3], [1000, 2], [560, 1]] as const) {
        await browserFixture.withPage({ html: page.body }, { width, theme: "light" }, async (view) => {
          for (const task of [thisWeek, lastWeek]) {
            const at = `${width}px / ${task.title}`;
            const period = task === thisWeek ? "this-week" : "last-week";
            assert.equal((await historyRowsTracksIn(view, period)).length, tracks,
              `${width}px: the ${period} period draws ${tracks} column${tracks === 1 ? "" : "s"}`);
            const layout = await historyCardLayoutOf(view, period, task.id);
            assert.equal(layout.cardKeepsHeight, true, `${at}: the finished card keeps its closed height`);
            assert.equal(layout.oneSelectAndSubmit, true, `${at}: the form's select and submit are shown`);
            assert.deepEqual(layout.factLabels, ["Client", "Engagement", "Project", "Owner", "Due date"], `${at}: every fact row is labelled`);
            assert.equal(layout.factValues.length, 5, `${at}: every fact row prints a value`);
            assert.equal(layout.closeShown, true, `${at}: the × is offered while the panel is open`);
            assert.ok(layout.panelWidth > 0, `${at}: the panel states its own width`);
            assert.ok(layout.triggerWidth > 0, `${at}: the trigger is rendered`);
            if (width === 1366) {
              // Above two columns one finished card in a period spans it as a
              // horizontal row: title and client in one column, owner beside
              // them, the finish above the due line, and the priority, Done
              // badge and options in their own last column.
              const row = await historyRowLayoutOf(view, period, task.id);
              assert.equal(row.titleAndClientStacked, true, `${at}: title and client share the first column`);
              assert.equal(row.ownerBesideTitle, true, `${at}: the owner sits beside the title`);
              assert.equal(row.finishAboveDue, true, `${at}: the finish line sits above its own due line`);
              assert.equal(row.toolsInOwnColumn, true, `${at}: the tools sit in their own column`);
              assert.equal(row.toolsShown, true, `${at}: every tool is rendered`);
              assert.deepEqual(row.toolTexts.slice(0, 2), ["Low", "Done"], `${at}: priority and Done badge read in order`);
            }
          }
        });
      }
    } finally {
      await server?.close();
      restore();
    }
  });
});

/** One stored task in a named status, for the boards rendered without a store. */
function seedTask(status: "open" | "in_progress" | "waiting" | "done", title: string): Task {
  return {
    id: `task-${status}`,
    title,
    status,
    clientId: "client-1",
    engagementId: "engagement-1",
    owner: "",
    priority: "normal",
    context: "",
  };
}

// ---------------------------------------------------------------------------
// HTTP: navigating and moving
// ---------------------------------------------------------------------------

describe("board pages over HTTP", () => {
  it("shows linked cards with their fields and every scope link", async () => {
    // The board reads the local reference day itself, so the card's exact date
    // and its Overdue expectation are pinned to one deterministic clock and the
    // real clock is restored afterwards.
    const restore = withSystemClock(fixedClock());
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const base = { clientId: h.client.id, engagementId: h.engagement.id };
      const open = await server.store.createTask({
        ...base,
        title: "Open <task>",
        priority: "high",
        owner: "Ada",
        dueDate: "2026-06-30",
      });
      const waiting = await server.store.createTask({ ...base, title: "Waiting task", status: "waiting", owner: "" });
      const done = await server.store.createTask({
        ...base,
        projectId: h.project.id,
        title: "Done task",
        status: "done",
      });
      const inProgress = await server.store.createTask({ ...base, title: "Progress", status: "in_progress" });

      const reply = await send(server.origin, { path: "/kanban" });
      assert.equal(reply.status, 200);
      assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      // The board's responsive stylesheet is inline (the CSP forbids external
      // assets) and reflows the columns without hiding any action.
      assert.ok(reply.body.includes(BOARD_STYLE));
      assert.match(reply.body, /@media \(max-width:560px\)\{\.board,\.board-history \.history-rows\{grid-template-columns:minmax\(0,1fr\)\}/);
      assert.ok(!reply.body.includes("<script"));

      // Each task is in exactly one counted lane, linked from its title.
      const board = readKanban(reply.body);
      assert.deepEqual(laneTaskIds(board, "Open"), [open.id]);
      assert.deepEqual(laneTaskIds(board, "In progress"), [inProgress.id]);
      assert.deepEqual(laneTaskIds(board, "Waiting"), [waiting.id]);
      assert.deepEqual(laneTaskIds(board, "Done"), [], "a done task stays out of the three active lanes");
      // The board entry opens on its own Kanban introduction: one Kanban page
      // heading, the counted summary beneath it, one creation destination in
      // the same introduction, and the Task view switch with Board selected
      // below that introduction.
      assert.deepEqual(headingsOf(reply.body), ["Kanban"], "the board entry has one Kanban heading");
      assert.equal(board.heading, "Kanban", "the introduction's heading is Kanban");
      assert.equal(board.summary, "4 tasks across 1 client", "the introduction counts the visible tasks and clients");
      assert.equal(board.addTask, "/new/task", "the introduction offers the workspace's Add task");
      assert.equal(board.addTaskLabel, "Add task");
      assert.equal(board.addTaskInIntroduction, true, "the one Add task sits inside the introduction");
      assert.deepEqual(board.introHrefs, ["/new/task"], "the introduction holds that one destination");
      const main = mainOf(reply.body);
      assert.equal(main.match(/class="action-primary primary-add ui-link"/g)?.length, 1,
        "the document holds exactly one filled Add task in main");
      // The board's own heading and its closed scope picker read together,
      // before the lanes.
      assert.equal(board.boardHeading, "Task board", "the board bar names the Task board");
      assert.equal(board.picker, "Scope: All work");
      assert.equal(board.pickerOpen, false, "the scope picker arrives closed");
      const switchGroup = readRadioGroup(new Page(reply.body), "Task view");
      assert.ok(switchGroup !== undefined, "the board entry offers the Task view switch");
      assert.deepEqual(switchGroup!.choices.map((one) => one.label), ["List", "Board"]);
      assert.equal(switchGroup!.selected, "board", "the board entry arrives on Board");

      // The open card's face shows the title, the plain priority, the owner and
      // the readable date with its attention badge, all escaped. Status is the
      // lane heading, so the face repeats none of it.
      const openCard = cardOfId(board, open.id)!;
      assert.equal(openCard.title, "Open <task>");
      assert.equal(openCard.client, "Acme <client>", "the closed face names the client");
      assert.equal(openCard.href, `/tasks/${open.id}`);
      // The face carries two separately readable links: the task's own title and
      // the client's name beside it, each reaching its record.
      assert.equal(openCard.clientHref, `/clients/${h.client.id}`, "the face's client name links its client record");
      assert.deepEqual(openCard.faceHrefs, [`/tasks/${open.id}`, `/clients/${h.client.id}`],
        "the closed face holds the task title and the client name, each its own link");
      for (const href of openCard.faceHrefs) {
        const followed = await send(server.origin, { path: href });
        assert.equal(followed.status, 200, `the face link ${href} opens its record`);
      }
      // The client name on the closed face is prose, not a structural title:
      // the sheet the server itself sent draws it with a resting underline at
      // both widths and in both themes, so a reader sees it is a link of its
      // own before pointing at it. This is the served style, not a rule's text:
      // restoring the structural renderer for the face's client, or a
      // `text-decoration:none` rule over it, drops the underline and fails here
      // while the List's own treatment stays checked by its own suite.
      const served = new Page(reply.body);
      // The document carries the List panel beside the Board one, and both draw
      // task rows, so the card is read inside the Board panel only.
      const boardPanel = served.having("data-panel", "task-board")[0];
      assert.ok(boardPanel !== undefined, "the document carries its Board panel");
      const boardCard = served
        .within(boardPanel, "data-record-id")
        .find((one) => attrOf(one, "data-record-id") === open.id);
      assert.ok(boardCard !== undefined, "the served board draws the task's own card");
      const face = served
        .within(boardCard, "data-field")
        .find((one) => attrOf(one, "data-field") === "face");
      const clientOnFace = served
        .within(face, "data-field")
        .filter((one) => attrOf(one, "data-field") === "client")
        .flatMap((one) => served.links(one))[0];
      assert.ok(clientOnFace !== undefined, "the closed face carries the client's own anchor");
      assert.equal(clientOnFace!.href, `/clients/${h.client.id}`, "the face anchor opens the client record");
      assert.ok(reply.body.includes(BOARD_STYLE), "the served document carries the board's own sheet");
      for (const width of [390, 1366]) {
        for (const theme of ["light", "dark"] as const) {
          await browserFixture.withPage({ origin: server.origin, path: "/kanban" }, { width, theme }, async (view) => {
            const anchor = boardCardOf(view, "open", open.id)
              .locator('[data-field="face"] [data-field="client"] a')
              .first();
            const at = `${width} px ${theme}`;
            assert.equal(await anchor.getAttribute("href"), `/clients/${h.client.id}`,
              `${at}: the face anchor opens the client record`);
            const resting = await restingStyle(view, anchor, ["text-decoration-line"]);
            assert.equal(resting["text-decoration-line"], "underline",
              `${at}: the client name is underlined on the closed face before interaction`);
          });
        }
      }
      assert.equal(openCard.priority, "High");
      assert.equal(openCard.owner, "Ada");
      assert.equal(openCard.date, "Tue 30 Jun 2026 Overdue");
      assert.equal(openCard.day, "2026-06-30");
      assert.equal(openCard.attention, "Overdue");
      // The page emitted the stored title escaped.
      const cardMarkup = openCard.outer;
      assert.ok(cardMarkup.includes(escapeHtml("Open <task>")));
      assert.ok(!cardMarkup.includes("<task>"));
      // The ancestry and the form sit in the one closed Task options disclosure.
      assert.equal(openCard.options?.summary, "Task options");
      assert.equal(openCard.options?.open, false);
      assert.equal(openCard.facts.get("client"), "Acme <client>");
      assert.equal(openCard.facts.get("engagement"), "Delivery");
      assert.equal(openCard.facts.get("project"), "(no project)");
      assert.equal(openCard.facts.get("owner"), "Ada");
      assert.equal(openCard.facts.get("due-date"), "Tue 30 Jun 2026 Overdue");
      assert.ok(cardMarkup.includes(`href="/clients/${h.client.id}"`), "the ancestry links the client");
      assert.ok(cardMarkup.includes(`href="/engagements/${h.engagement.id}"`), "the ancestry links the engagement");
      assert.doesNotMatch(cardMarkup, /Draft/);
      // The waiting task's closed face omits the owner entirely and its options
      // identify the owner as unset.
      const waitingCard = cardOfId(board, waiting.id)!;
      assert.equal(waitingCard.owner, "");
      assert.equal(waitingCard.facts.get("owner"), "(none)");
      // The done task stays out of the three active lanes; Show done reveals it
      // under its period with the same options facts.
      assert.equal(cardOfId(board, done.id), undefined, "the done task sits outside the active lanes");
      const revealed = readKanban(
        (await send(server.origin, { path: "/kanban", cookie: "devmesh_show_done=1" })).body,
      );
      const doneCard = cardOfId(revealed, done.id)!;
      assert.ok(doneCard !== undefined, "Show done reveals the done task");
      assert.equal(doneCard.facts.get("project"), "Project <one>", "the revealed card names its project");
      assert.ok(doneCard.outer.includes(`href="/projects/${h.project.id}"`));
      assert.ok(revealed.historyPeriods.some((period) => period.cards.some((one) => one.id === done.id)),
        "the revealed done task sits inside a period");

      // The move forms post to each task's own endpoint with the validated scope
      // and current identity as assertions, and one card discloses one form.
      const move = openCard.move!;
      assert.equal(move.action, `/tasks/${open.id}/move`);
      const submitted = submittedValues(move);
      assert.equal(submitted["status"], "open");
      assert.equal(submitted["scopeKind"], "all");
      assert.equal(submitted["scopeId"], "");
      assert.equal(submitted["id"], open.id);
      assert.equal(submitted["clientId"], h.client.id);
      assert.equal(submitted["engagementId"], h.engagement.id);
      assert.equal(submitted["projectId"], "");
      // The button is a native submit control with a text label, and the
      // status select offers every board status with the card's own selected.
      assert.equal(move.submit, "Move");
      assert.equal(move.label, "Move to");
      assert.deepEqual(
        move.options.map((option) => [option.value, option.label]),
        [["open", "Open"], ["in_progress", "In progress"], ["waiting", "Waiting"], ["done", "Done"]],
      );
      assert.equal(move.selected, "open");

      // The scope picker offers all → client → engagement → project inside main.
      assert.equal(board.picker, "Scope: All work");
      assert.deepEqual(
        board.scopes.map((scope) => [scope.label, scope.href]),
        [
          ["All work", "/kanban"],
          ["Acme <client>", `/clients/${h.client.id}/kanban`],
          ["Other", `/clients/${h.otherClient.id}/kanban`],
          ["Delivery", `/engagements/${h.engagement.id}/kanban`],
          ["Sibling", `/engagements/${h.sibling.id}/kanban`],
          ["Project <one> (Delivery)", `/projects/${h.project.id}/kanban`],
          ["Second (Delivery)", `/projects/${h.secondProject.id}/kanban`],
        ],
      );
      assert.deepEqual(board.scopes.filter((scope) => scope.current).map((scope) => scope.label), ["All work"]);
      // The board toolbar holds one picker and one scope-wide Add task.
      assert.equal(board.addTask, "/new/task");
      // Four visible tasks all belong to one client, so the heading summary
      // counts four tasks and one distinct client, never four clients.
      assert.equal(board.summary, "4 tasks across 1 client");
      assert.equal(
        board.lanes.reduce((total, lane) => total + lane.cards.length, 0),
        3,
        "the three active lanes show the three non-done tasks",
      );
      assert.equal(board.showDone?.count, "1", "the switch counts the hidden done task");
      // The toolbar holds one closed picker and one scope-wide Add task, and
      // the lanes follow it.
      assert.equal(
        mainOf(reply.body).match(/class="action-primary primary-add ui-link"/g)?.length,
        1,
        "the document holds exactly one filled Add task",
      );
      assert.match(reply.body, /<div class="boardbar" data-board-header>[\s\S]*?<\/div>\n<div class="board" role="group"/);
    } finally {
      await server.close();
      restore();
    }
  });

  it("offers one closed picker whose grouped navigation names every real scope once", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      // Same-named records stay distinct, and one archived sibling must not be
      // offered as a choice.
      const twinA = await server.store.createEngagement({ clientId: h.client.id, name: "Same name" });
      const twinB = await server.store.createEngagement({ clientId: h.otherClient.id, name: "Same name" });
      await server.store.setArchived("engagement", h.sibling.id, true);
      const body = (await send(server.origin, { path: "/kanban" })).body;
      const board = readKanban(body);
      // Exactly one closed picker, and no choice list on initial display.
      assert.equal(board.picker, "Scope: All work");
      assert.equal(board.pickerOpen, false);
      // One named navigation, grouped by kind in order, records in stored order,
      // the archived one absent. The groups are read inside the named navigation.
      assert.equal(board.navigationLabel, "Board scopes");
      assert.deepEqual(
        board.groups.map((group) => group.heading),
        ["All work", "Clients", "Engagements", "Projects"],
      );
      assert.deepEqual(
        board.groups.map((group) => group.links.map((link) => [link.label, link.href])),
        [
          [["All work", "/kanban"]],
          [
            ["Acme <client>", `/clients/${h.client.id}/kanban`],
            ["Other", `/clients/${h.otherClient.id}/kanban`],
          ],
          [
            ["Delivery", `/engagements/${h.engagement.id}/kanban`],
            ["Same name", `/engagements/${twinA.id}/kanban`],
            ["Same name", `/engagements/${twinB.id}/kanban`],
          ],
          [
            ["Project <one> (Delivery)", `/projects/${h.project.id}/kanban`],
            ["Second (Delivery)", `/projects/${h.secondProject.id}/kanban`],
          ],
        ],
      );
      assert.deepEqual(
        board.scopes.map((scope) => [scope.label, scope.href]),
        [
          ["All work", "/kanban"],
          ["Acme <client>", `/clients/${h.client.id}/kanban`],
          ["Other", `/clients/${h.otherClient.id}/kanban`],
          ["Delivery", `/engagements/${h.engagement.id}/kanban`],
          ["Same name", `/engagements/${twinA.id}/kanban`],
          ["Same name", `/engagements/${twinB.id}/kanban`],
          ["Project <one> (Delivery)", `/projects/${h.project.id}/kanban`],
          ["Second (Delivery)", `/projects/${h.secondProject.id}/kanban`],
        ],
      );
      // The archived sibling is not offered and only the matching choice is current.
      assert.ok(!board.scopes.some((scope) => scope.href === `/engagements/${h.sibling.id}/kanban`));
      assert.deepEqual(board.scopes.filter((scope) => scope.current).map((scope) => scope.label), ["All work"]);
      // The four counted lanes are empty and in order after the toolbar.
      assert.deepEqual(board.lanes.map((lane) => lane.name), ["Open", "In progress", "Waiting"]);
      assert.deepEqual(laneCounts(board), [0, 0, 0]);
      assert.equal(board.addTask, "/new/task");
    } finally {
      await server.close();
    }
  });

  it("encodes a raw scope id once in the picker and every Add destination", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Odd <name>" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "E" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "P" });
      // A record whose id needs encoding in a path segment.
      const odd = await server.store.createEngagement({ clientId: client.id, name: "Odd & co" });
      assert.ok(odd.id !== "");
      const body = (await send(server.origin, { path: `/engagements/${encodeURIComponent(odd.id)}/kanban` })).body;
      assert.ok(body.includes("<h1>Kanban</h1>"));
      assert.ok(body.includes('<span data-field="scope-summary">Scope: Engagement \u00b7 Odd &amp; co</span>'));
      assert.match(
        body,
        new RegExp(`<a href="/engagements/${encodeURIComponent(odd.id)}/tasks/new"[^>]*class="action-primary primary-add ui-link"[^>]*>`),
      );
      void project;
    } finally {
      await server.close();
    }
  });

  it("follows the scope links all → client → engagement → project → all", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const base = { clientId: h.client.id, engagementId: h.engagement.id };
      const engagementOnly = await server.store.createTask({ ...base, title: "Engagement-only task" });
      const projectTask = await server.store.createTask({ ...base, projectId: h.project.id, title: "Project task" });
      const siblingTask = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.sibling.id,
        title: "Sibling task",
      });

      // From the whole board a test follows a rendered scope link, never a
      // guessed path: read the client link's href and request it.
      const all = await send(server.origin, { path: "/kanban" });
      const clientHref = new RegExp(`href="(/clients/${h.client.id}/kanban)"`).exec(all.body)?.[1];
      assert.ok(clientHref !== undefined);
      const clientBoard = await send(server.origin, { path: clientHref });
      assert.equal(clientBoard.status, 200);
      // The shell's one heading is Kanban; the picker names the board's scope.
      assert.ok(clientBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(clientBoard.body.includes('<span data-field="scope-summary">Scope: Client \u00b7 Acme &lt;client&gt;</span>'));
      // The single Add task destination is the client's own creation form.
      assert.match(
        clientBoard.body,
        new RegExp(`<a href="/new/task\\?client=${h.client.id}"[^>]*class="action-primary primary-add ui-link"`),
      );
      // A client board includes all its engagements' work.
      assert.deepEqual(
        laneTaskIds(readKanban(clientBoard.body), "Open")
          .concat(laneTaskIds(readKanban(clientBoard.body), "In progress"), laneTaskIds(readKanban(clientBoard.body), "Waiting"), laneTaskIds(readKanban(clientBoard.body), "Done"))
          .sort(),
        [engagementOnly.id, projectTask.id, siblingTask.id].sort(),
      );

      const engagementHref = new RegExp(`href="(/engagements/${h.engagement.id}/kanban)"`).exec(clientBoard.body)?.[1];
      assert.ok(engagementHref !== undefined);
      const engagementBoard = await send(server.origin, { path: engagementHref });
      assert.equal(engagementBoard.status, 200);
      assert.ok(engagementBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(engagementBoard.body.includes('<span data-field="scope-summary">Scope: Engagement \u00b7 Delivery</span>'));
      assert.match(
        engagementBoard.body,
        new RegExp(`<a href="/engagements/${h.engagement.id}/tasks/new"[^>]*class="action-primary primary-add ui-link"`),
      );
      // An engagement board includes engagement-only and project work, but no
      // sibling engagement's work.
      assert.deepEqual(
        laneTaskIds(readKanban(engagementBoard.body), "Open")
          .concat(laneTaskIds(readKanban(engagementBoard.body), "In progress"), laneTaskIds(readKanban(engagementBoard.body), "Waiting"), laneTaskIds(readKanban(engagementBoard.body), "Done"))
          .sort(),
        [engagementOnly.id, projectTask.id].sort(),
      );
      assert.ok(!engagementBoard.body.includes("Sibling task"));

      const projectHref = new RegExp(`href="(/projects/${h.project.id}/kanban)"`).exec(engagementBoard.body)?.[1];
      assert.ok(projectHref !== undefined);
      const projectBoard = await send(server.origin, { path: projectHref });
      assert.equal(projectBoard.status, 200);
      assert.ok(projectBoard.body.includes("<h1>Kanban</h1>"));
      assert.ok(
        projectBoard.body.includes('<span data-field="scope-summary">Scope: Project \u00b7 Project &lt;one&gt;</span>'),
      );
      assert.match(
        projectBoard.body,
        new RegExp(`<a href="/projects/${h.project.id}/tasks/new"[^>]*class="action-primary primary-add ui-link"`),
      );
      // A project board includes only the project's own tasks.
      assert.deepEqual(
        ["Open", "In progress", "Waiting", "Done"].flatMap((name) => laneTaskIds(readKanban(projectBoard.body), name)),
        [projectTask.id],
      );
      assert.ok(!projectBoard.body.includes("Engagement-only task"));

      // Every board's scope navigation links back to the whole board.
      const backHref = new RegExp(`href="(/kanban)"`).exec(projectBoard.body)?.[1];
      assert.equal(backHref, "/kanban");
      const back = await send(server.origin, { path: backHref as string });
      assert.equal(back.status, 200);
      assert.deepEqual(
        laneTaskIds(readKanban(back.body), "Open")
          .concat(laneTaskIds(readKanban(back.body), "In progress"), laneTaskIds(readKanban(back.body), "Waiting"), laneTaskIds(readKanban(back.body), "Done"))
          .sort(),
        [engagementOnly.id, projectTask.id, siblingTask.id].sort(),
      );
    } finally {
      await server.close();
    }
  });

  it("offers a keyboard-native status select on each card and moves through it", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Keyboard",
        status: "open",
      });
      const board = await send(server.origin, { path: "/kanban" });
      const move = cardOfId(readKanban(board.body), task.id)!.move!;
      const form = { action: move.action, controls: new Map(Object.entries(submittedValues(move))) };
      // The rendered control is a native select on the card's own status.
      assert.equal(form.controls.get("status"), "open");
      // Submit it unchanged: a movement to the status the card already holds
      // is still offered and redirects without any other edit.
      const sameReply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(sameReply.status, 303);
      assert.equal(redirectTarget(sameReply), "/kanban");
      const stillOpen = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(stillOpen !== undefined);
      assert.equal(stillOpen.status, "open");

      // Choosing a different status through the same rendered select moves it.
      form.controls.set("status", "waiting");
      const movedReply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(movedReply.status, 303);
      assert.equal(redirectTarget(movedReply), "/kanban");
      const moved = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(moved !== undefined);
      assert.equal(moved.status, "waiting");
      const after = await send(server.origin, { path: "/kanban" });
      const afterBoard = readKanban(after.body);
      assert.deepEqual(laneTaskIds(afterBoard, "Waiting"), [task.id]);
      // The waiting card's rendered select shows the new status selected.
      assert.equal(cardOfId(afterBoard, task.id)!.move!.selected, "waiting");
    } finally {
      await server.close();
    }
  });

  it("moves a card through the rendered controls and redirects to the validated scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Move me",
        status: "open",
      });
      const board = await send(server.origin, { path: "/kanban" });
      const move = cardOfId(readKanban(board.body), task.id)!.move!;
      const form = { action: move.action, controls: new Map(Object.entries(submittedValues(move))) };
      // The rendered form shows the card's own status; the movement submits a
      // different one through the status select a browser would submit.
      assert.equal(form.controls.get("status"), "open");
      form.controls.set("status", "in_progress");
      // A stray field is ignored: it is never an edit.
      const reply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: { ...Object.fromEntries(form.controls), title: "Edited title", owner: "Mallory" },
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), "/kanban");
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!;
      assert.equal(stored.status, "in_progress");
      // The other fields were not edited.
      assert.equal(stored.title, "Move me");
      assert.equal(stored.owner, "");
      // The in-progress column now holds the task.
      const after = await send(server.origin, { path: "/kanban" });
      const afterBoard = readKanban(after.body);
      assert.deepEqual(laneTaskIds(afterBoard, "In progress"), [task.id]);
      assert.deepEqual(laneTaskIds(afterBoard, "Open"), []);
    } finally {
      await server.close();
    }
  });

  it("preserves the narrowed scope in the redirect and the board", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Project task",
      });
      const board = await send(server.origin, { path: `/projects/${h.project.id}/kanban` });
      const move = cardOfId(readKanban(board.body), task.id)!.move!;
      const form = { action: move.action, controls: new Map(Object.entries(submittedValues(move))) };
      assert.equal(form.controls.get("scopeKind"), "project");
      assert.equal(form.controls.get("scopeId"), h.project.id);
      assert.equal(form.controls.get("status"), "open");
      form.controls.set("status", "done");
      const reply = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), `/projects/${h.project.id}/kanban`);
      const after = await send(server.origin, {
        path: redirectTarget(reply),
        cookie: "devmesh_show_done=1",
      });
      const afterBoard = readKanban(after.body);
      assert.deepEqual(laneTaskIds(afterBoard, "Done"), [], "the active board draws no Done lane");
      assert.deepEqual(
        afterBoard.historyPeriods.flatMap((period) => period.cards.map((card) => card.id)),
        [task.id],
        "the finished task is revealed by the remembered switch",
      );
    } finally {
      await server.close();
    }
  });

  it("refuses a submitted return URL and redirects only to the server-built scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "No return URL",
      });
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: {
          status: "done",
          scopeKind: "client",
          scopeId: h.client.id,
          id: task.id,
          returnUrl: "https://evil.example/",
          next: "//evil.example",
        },
      });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), `/clients/${h.client.id}/kanban`);
    } finally {
      await server.close();
    }
  });

  it("keeps the board working across a restart", async () => {
    const dir = tempDir();
    const first = await running(dir);
    let taskId: string;
    try {
      const h = await hierarchy(first.store);
      taskId = (await first.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Survives",
        status: "waiting",
      })).id;
      const board = await send(first.origin, { path: "/kanban" });
      assert.deepEqual(laneTaskIds(readKanban(board.body), "Waiting"), [taskId]);
    } finally {
      await first.close();
    }
    const second = await running(dir);
    try {
      const board = await send(second.origin, { path: "/kanban" });
      assert.equal(board.status, 200);
      assert.deepEqual(laneTaskIds(readKanban(board.body), "Waiting"), [taskId]);
    } finally {
      await second.close();
    }
  });

  it("names the selected client in a client board's heading summary even with no tasks", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      assert.equal(client.id, "client-1");
      const reply = await send(server.origin, { path: `/clients/${client.id}/kanban` });
      assert.equal(reply.status, 200);
      const board = readKanban(reply.body);
      assert.equal(board.heading, "Kanban");
      // The original formatter counted no distinct clients here and read
      // `0 tasks across 0 clients`; the client board names its own client.
      assert.equal(board.summary, "0 tasks for Northwind Advisory",
        "the empty client board names the client it shows");
      assert.equal(board.picker, "Scope: Client \u00b7 Northwind Advisory");
    } finally {
      await server.close();
    }
  });

  it("follows the scriptless scope links to another client and names it in the summary", async () => {
    const server = await running();
    try {
      const northwind = await server.store.createClient({ name: "Northwind Advisory" });
      const cedar = await server.store.createClient({ name: "Cedar & Pine" });
      assert.equal(northwind.id, "client-1");
      assert.equal(cedar.id, "client-2");
      const northwindEngagement = await server.store.createEngagement({ clientId: northwind.id, name: "Delivery" });
      const cedarEngagement = await server.store.createEngagement({ clientId: cedar.id, name: "Delivery" });
      await server.store.createTask({
        clientId: northwind.id,
        engagementId: northwindEngagement.id,
        title: "Waiting task",
        status: "waiting",
      });
      await server.store.createTask({
        clientId: cedar.id,
        engagementId: cedarEngagement.id,
        title: "Open task",
        status: "open",
      });
      // The scriptless navigation is a request to the served link's own href.
      const origin = await send(server.origin, { path: `/clients/${northwind.id}/kanban` });
      assert.equal(origin.status, 200);
      const originBoard = readKanban(origin.body);
      assert.equal(originBoard.summary, "1 task for Northwind Advisory");
      const cedarLink = originBoard.scopes.find((scope) => scope.label === "Cedar & Pine");
      assert.ok(cedarLink !== undefined, "the scope navigation lists Cedar & Pine");
      assert.equal(cedarLink!.href, `/clients/${cedar.id}/kanban`);
      const destination = await send(server.origin, { path: cedarLink!.href });
      assert.equal(destination.status, 200);
      const destinationPage = new Page(destination.body);
      const destinationBoard = readKanban(destination.body);
      const intro = destinationPage
        .withAttr("data-board-intro")
        .find((element) => destinationPage.descendants(element).some((one) => one.tag === "h1"));
      assert.ok(intro !== undefined, "the client board opens on its own introduction");
      const summary = destinationPage
        .within(intro!, "data-field")
        .find((one) => attrOf(one, "data-field") === "summary");
      assert.ok(summary !== undefined, "the introduction marks its summary");
      // The original formatter read `1 task across 1 client` here; the client
      // board now names the client it opens, escaped once in its own markup.
      assert.equal(destinationBoard.summary, "1 task for Cedar & Pine");
      assert.ok(summary!.outer.includes("1 task for Cedar &amp; Pine"),
        "the stored client name is escaped once in the summary markup");
    } finally {
      await server.close();
    }
  });

  it("keeps the workspace across wording and counts a client board's finished task while Show done is off", async () => {
    const server = await running();
    try {
      const northwind = await server.store.createClient({ name: "Northwind Advisory" });
      const cedar = await server.store.createClient({ name: "Cedar & Pine" });
      const northwindEngagement = await server.store.createEngagement({ clientId: northwind.id, name: "Delivery" });
      const cedarEngagement = await server.store.createEngagement({ clientId: cedar.id, name: "Delivery" });
      await server.store.createTask({
        clientId: northwind.id,
        engagementId: northwindEngagement.id,
        title: "Waiting task",
        status: "waiting",
      });
      await server.store.createTask({
        clientId: northwind.id,
        engagementId: northwindEngagement.id,
        title: "Finished task",
        status: "done",
      });
      await server.store.createTask({
        clientId: cedar.id,
        engagementId: cedarEngagement.id,
        title: "Open task",
        status: "open",
      });
      const workspace = await send(server.origin, { path: "/kanban" });
      assert.equal(workspace.status, 200);
      const workspaceBoard = readKanban(workspace.body);
      // The whole-workspace board keeps its distinct-client count and wording,
      // including the finished task that Show done keeps hidden.
      assert.equal(workspaceBoard.summary, "3 tasks across 2 clients");
      const northwindLink = workspaceBoard.scopes.find((scope) => scope.label === "Northwind Advisory");
      assert.ok(northwindLink !== undefined, "the scope navigation lists Northwind Advisory");
      assert.equal(northwindLink!.href, `/clients/${northwind.id}/kanban`);
      const clientReply = await send(server.origin, { path: northwindLink!.href });
      assert.equal(clientReply.status, 200);
      const clientBoard = readKanban(clientReply.body);
      assert.equal(clientBoard.showDone?.enabled, false, "the client board arrives with Show done off");
      assert.equal(clientBoard.summary, "2 tasks for Northwind Advisory",
        "the client board sums every selected task, finished ones included");
    } finally {
      await server.close();
    }
  });

  it("shows an empty client board's named summary in full without clipping or overlap", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const origin = server.origin;
      const path = `/clients/${client.id}/kanban`;
      const overlaps = (
        first: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
        second: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
      ): boolean =>
        first.left < second.right - LAYOUT_EPSILON &&
        second.left < first.right - LAYOUT_EPSILON &&
        first.top < second.bottom - LAYOUT_EPSILON &&
        second.top < first.bottom - LAYOUT_EPSILON;
      for (const width of [390, 1366]) {
        for (const theme of ["light", "dark"] as const) {
          const at = `${width}px ${theme}`;
          await browserFixture.withPage({ origin, path }, { width, theme }, async (view) => {
            const intro = view.locator("[data-board-intro]").first();
            const heading = intro.locator("h1").first();
            const summary = intro.locator('[data-field="summary"]').first();
            const add = intro.locator('[data-action="add-task"]').first();
            const header = view.locator("[data-board-header]").first();
            assert.equal(await heading.innerText(), "Kanban", `${at}: Kanban heads the introduction`);
            assert.equal(await summary.innerText(), "0 tasks for Northwind Advisory",
              `${at}: the complete summary is displayed`);
            const summaryBox = await renderedBox(summary, `${at} summary`);
            const introBox = await renderedBox(intro, `${at} introduction`);
            const headingBox = await renderedBox(heading, `${at} heading`);
            const addBox = await renderedBox(add, `${at} add task`);
            const headerBox = await renderedBox(header, `${at} board header`);
            const lines = await summary.evaluate((element) => {
              const rects: { left: number; top: number; right: number; bottom: number; width: number; height: number }[] = [];
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                if ((node.textContent ?? "").trim() === "") continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                for (const rect of Array.from(range.getClientRects())) {
                  if (rect.width > 0 && rect.height > 0) {
                    rects.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
                  }
                }
              }
              return rects;
            });
            assert.ok(lines.length >= 1, `${at}: the summary draws at least one line of text`);
            assert.ok(summaryBox.width > 0 && summaryBox.height > 0, `${at}: the summary is laid out`);
            for (const line of lines) {
              assert.ok(line.left >= summaryBox.left - LAYOUT_EPSILON && line.right <= summaryBox.right + LAYOUT_EPSILON,
                `${at}: a summary line fits inside the summary box`);
              assert.ok(line.top >= summaryBox.top - LAYOUT_EPSILON && line.bottom <= summaryBox.bottom + LAYOUT_EPSILON,
                `${at}: a summary line fits vertically inside the summary`);
              assert.ok(line.left >= introBox.left - LAYOUT_EPSILON && line.right <= introBox.right + LAYOUT_EPSILON,
                `${at}: a summary line fits inside the introduction`);
              assert.ok(line.left >= -LAYOUT_EPSILON && line.right <= width + LAYOUT_EPSILON,
                `${at}: a summary line stays inside the viewport width`);
              assert.ok(line.top >= headingBox.bottom - LAYOUT_EPSILON,
                `${at}: the summary sits below the Kanban heading`);
              assert.ok(!overlaps(line, addBox), `${at}: the summary clears the Add task control`);
              assert.ok(!overlaps(line, headerBox), `${at}: the summary clears the following board header`);
            }
          });
        }
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe("board movement refusals", () => {
  it("returns a correctable invalid-status FormError retaining status and scope", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Status test",
        status: "open",
      });
      const before = JSON.stringify(server.store.snapshot());
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: {
          status: "paused",
          scopeKind: "engagement",
          scopeId: h.engagement.id,
          id: task.id,
          clientId: h.client.id,
          engagementId: h.engagement.id,
          projectId: "",
        },
      });
      assert.equal(reply.status, 400);
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.match(reply.body, /role="alert"/);
      // The refusal reads as the user's own instruction, not the raw validator
      // sentence: one alert names the corrected status problem in one list entry.
      assert.match(reply.body, /<div role="alert"><ul><li>Choose a valid status<\/li><\/ul><\/div>/);
      assert.doesNotMatch(reply.body, /must be one of open/);
      // The submitted status and the validated scope are kept on the form.
      assert.match(reply.body, /<option value="paused" selected>paused \(not a valid choice\)<\/option>/);
      const form = parseForm(reply.body);
      assert.equal(form.action, `/tasks/${task.id}/move`);
      assert.equal(form.controls.get("status"), "paused");
      assert.equal(form.controls.get("scopeKind"), "engagement");
      assert.equal(form.controls.get("scopeId"), h.engagement.id);
      // The status select is the one marked control.
      assert.equal((reply.body.match(/aria-invalid="true"/g) ?? []).length, 1);
      assert.match(reply.body, /<select[^>]*\sid="field-status"[^>]*\saria-invalid="true"/);
      // Nothing was written.
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // A conflicting assertion alongside an invalid status is refused as a
      // plain 400 with no write, never turned into a correctable form: the
      // identity is checked before any correction is rendered.
      for (const extra of [
        { id: "task-999" },
        { clientId: h.otherClient.id },
        { projectId: h.secondProject.id },
      ] as Record<string, string>[]) {
        const conflict = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { status: "paused", scopeKind: "all", scopeId: "", ...extra },
        });
        assert.equal(conflict.status, 400, JSON.stringify(extra));
        assert.equal(conflict.headers.location, undefined, JSON.stringify(extra));
        assert.doesNotMatch(conflict.body, /role="alert"/, JSON.stringify(extra));
      }
      // A task outside the submitted scope alongside an invalid status is also
      // a plain 400 with no write.
      const outside = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "paused", scopeKind: "project", scopeId: h.secondProject.id },
      });
      assert.equal(outside.status, 400);
      assert.equal(outside.headers.location, undefined);
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // A corrected resubmission of the kept form saves and redirects to the
      // retained scope.
      form.controls.set("status", "waiting");
      const corrected = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: Object.fromEntries(form.controls),
      });
      assert.equal(corrected.status, 303);
      assert.equal(redirectTarget(corrected), `/engagements/${h.engagement.id}/kanban`);
      assert.equal(server.store.snapshot().tasks.find((c) => c.id === task.id)!.status, "waiting");
    } finally {
      await server.close();
    }
  });

  it("corrects an invalid status resubmitted with omitted identity assertions", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Optional assertions",
        status: "open",
      });
      // The rendered card form carries assertions; dropping some or all keeps
      // them optional in the submission, as the interface says they are.
      const renderedCard = cardOfId(readKanban((await send(server.origin, { path: "/kanban" })).body), task.id)!.move!;
      const rendered = { action: renderedCard.action, controls: new Map(Object.entries(submittedValues(renderedCard))) };
      const submissions: Record<string, string>[] = [
        { status: "paused", scopeKind: "all", scopeId: "" },
        { status: "paused", scopeKind: "all", scopeId: "", id: task.id },
        {
          status: "paused",
          scopeKind: "engagement",
          scopeId: h.engagement.id,
          clientId: h.client.id,
          engagementId: h.engagement.id,
        },
      ];
      for (const form of submissions) {
        const before = JSON.stringify(server.store.snapshot());
        const reply = await send(server.origin, { method: "POST", path: rendered.action, form });
        assert.equal(reply.status, 400, JSON.stringify(form));
        assert.match(reply.body, /role="alert"/, JSON.stringify(form));
        // The corrected form keeps the invalid status and the validated scope.
        const correction = parseForm(reply.body);
        assert.equal(correction.controls.get("status"), "paused", JSON.stringify(form));
        assert.equal(correction.controls.get("scopeKind"), form["scopeKind"], JSON.stringify(form));
        assert.equal(correction.controls.get("scopeId"), form["scopeId"], JSON.stringify(form));
        // It renders only the assertions that were submitted, never a blank one.
        for (const key of ["id", "clientId", "engagementId", "projectId"] as const) {
          assert.equal(correction.controls.get(key), form[key], `${key} ${JSON.stringify(form)}`);
        }
        assert.deepEqual([...correction.controls.keys()].sort(), Object.keys(form).sort(), JSON.stringify(form));
        assert.equal(JSON.stringify(server.store.snapshot()), before, JSON.stringify(form));

        // Correcting the status and resubmitting that very form now succeeds
        // and redirects to the retained scope: assertions are never invented.
        correction.controls.set("status", "in_progress");
        const corrected = await send(server.origin, {
          method: "POST",
          path: correction.action,
          form: Object.fromEntries(correction.controls),
        });
        assert.equal(corrected.status, 303, JSON.stringify(form));
        assert.equal(
          redirectTarget(corrected),
          form["scopeKind"] === "all" ? "/kanban" : `/engagements/${h.engagement.id}/kanban`,
          JSON.stringify(form),
        );
        assert.equal(
          server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!.status,
          "in_progress",
        );
        // Put it back so the next submission starts from the same state.
        const back = await send(server.origin, {
          method: "POST",
          path: rendered.action,
          form: { status: "open", scopeKind: "all", scopeId: "", id: task.id },
        });
        assert.equal(back.status, 303);
      }
    } finally {
      await server.close();
    }
  });

  it("refuses an invalid scope with 400 and no write", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "T" });
      const before = JSON.stringify(server.store.snapshot());
      for (const form of [
        { status: "done", scopeKind: "team", scopeId: "" },
        { status: "done", scopeKind: "all", scopeId: h.client.id },
        { status: "done", scopeKind: "client", scopeId: "" },
        { status: "done", scopeKind: "client", scopeId: "client-999" },
        { status: "done", scopeKind: "engagement", scopeId: "engagement-999" },
        { status: "done", scopeKind: "project", scopeId: "project-999" },
        { status: "done", scopeKind: "", scopeId: "" },
      ]) {
        const reply = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { ...form, id: task.id },
        });
        assert.equal(reply.status, 400, JSON.stringify(form));
        // A plain-text refusal, not a success redirect.
        assert.equal(reply.headers.location, undefined, JSON.stringify(form));
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses conflicting identity or scope assertions with 400 and no write", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Assert",
      });
      const before = JSON.stringify(server.store.snapshot());
      const cases: Record<string, string>[] = [
        { id: "task-999" },
        { clientId: h.otherClient.id },
        { engagementId: h.sibling.id },
        { projectId: h.secondProject.id },
        { projectId: "" },
      ];
      for (const extra of cases) {
        const reply = await send(server.origin, {
          method: "POST",
          path: `/tasks/${task.id}/move`,
          form: { status: "done", scopeKind: "all", scopeId: "", ...extra },
        });
        assert.equal(reply.status, 400, JSON.stringify(extra));
        assert.equal(reply.headers.location, undefined, JSON.stringify(extra));
      }
      // The task is outside a sibling project's scope: refused.
      const outside = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "done", scopeKind: "project", scopeId: h.secondProject.id },
      });
      assert.equal(outside.status, 400);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses a malformed or unknown URL id as 404", async () => {
    const server = await running();
    try {
      await hierarchy(server.store);
      const before = JSON.stringify(server.store.snapshot());
      for (const path of [
        "/clients/client-999/kanban",
        "/engagements/engagement-999/kanban",
        "/projects/project-999/kanban",
        "/clients/%E0%A4%A/kanban",
        "/engagements/%ZZ/kanban",
      ]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 404, path);
      }
      for (const path of ["/tasks/task-999/move", "/tasks/%E0%A4%A/move"]) {
        const reply = await send(server.origin, {
          method: "POST",
          path,
          form: { status: "done", scopeKind: "all", scopeId: "" },
        });
        assert.equal(reply.status, 404, path);
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("keeps guard refusals before any handler runs", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Guarded" });
      const before = JSON.stringify(server.store.snapshot());
      // Wrong methods: board pages are GET-only, movement is POST-only.
      assert.equal((await send(server.origin, { method: "POST", path: "/kanban", form: {} })).status, 405);
      assert.equal((await send(server.origin, { method: "POST", path: `/clients/${h.client.id}/kanban`, form: {} })).status, 405);
      assert.equal((await send(server.origin, { path: `/tasks/${task.id}/move` })).status, 405);
      // A foreign Origin is refused (403) before any handler runs.
      const foreign = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        origin: "https://evil.example",
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(foreign.status, 403);
      // A foreign Host is refused.
      assert.equal((await send(server.origin, { path: "/kanban", host: "evil.example" })).status, 403);
      // An unsupported content type is refused.
      const wrongType = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        contentType: "application/json",
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(wrongType.status, 415);
      // An oversized body is refused.
      const huge = await send(server.origin, {
        method: "POST",
        path: `/tasks/${task.id}/move`,
        form: { status: "done", scopeKind: "all", scopeId: "", padding: "x".repeat(20 * 1024) },
      });
      assert.equal(huge.status, 413);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("returns a generic 500 on save failure with no success redirect", async () => {
    const dir = tempDir();
    const setup = await openStore(dir);
    let taskId: string;
    try {
      const h = await hierarchy(setup);
      taskId = (await setup.createTask({ clientId: h.client.id, engagementId: h.engagement.id, title: "Fragile" })).id;
    } finally {
      await setup.close();
    }
    const failingRename: Partial<FileSystem> = {
      renameSync: () => {
        const error = new Error("rename refused") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      },
    };
    const store = await openStore(dir, { fs: failingRename });
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${taskId}/move`,
        form: { status: "done", scopeKind: "all", scopeId: "" },
      });
      assert.equal(reply.status, 500);
      assert.equal(reply.headers.location, undefined, "no success redirect");
      assert.ok(!reply.body.includes("rename refused"), "the 500 is generic");
      // The committed memory still shows the task open: the failed save never
      // published the new status.
      assert.equal(store.snapshot().tasks.find((task) => task.id === taskId)!.status, "open");
    } finally {
      await server.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Archives and stale submissions
// ---------------------------------------------------------------------------

describe("board archives", () => {
  it("keeps an archived scope's board usable with a notice and an empty board", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Hidden",
      });
      await server.store.setArchived("project", h.project.id, true);
      const reply = await send(server.origin, { path: `/projects/${h.project.id}/kanban` });
      assert.equal(reply.status, 200);
      assert.ok(reply.body.includes("This record is archived"), "archive notice shown");
      assert.ok(reply.body.includes("stays editable"));
      // The board is empty: the archived task is hidden with its scope.
      const archivedBoard = readKanban(reply.body);
      assert.deepEqual(archivedBoard.lanes.flatMap((lane) => lane.cards), []);
      // The archived project is left out of the scope navigation, but the
      // project's own board URL stays reachable.
      assert.ok(!archivedBoard.scopes.some((scope) => scope.href === `/projects/${h.project.id}/kanban`));
      // Read the current stored task: the board never wrote anything.
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id);
      assert.ok(stored !== undefined);
      assert.equal(stored.status, "open");
      assert.equal(stored.archived ?? false, false);
      assert.equal(stored.title, "Hidden");
    } finally {
      await server.close();
    }
  });

  it("moves an archived task from a stale submission while the redirected board hides it", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Archived task",
        status: "open",
      });
      // The stale form was rendered before the archive; its assertions are the
      // record's own identity, so they still match the archived record.
      const staleForm = {
        status: "done",
        scopeKind: "all",
        scopeId: "",
        id: task.id,
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: "",
      };
      await server.store.setArchived("task", task.id, true);
      const reply = await send(server.origin, { method: "POST", path: `/tasks/${task.id}/move`, form: staleForm });
      assert.equal(reply.status, 303);
      assert.equal(redirectTarget(reply), "/kanban");
      const stored = server.store.snapshot().tasks.find((candidate) => candidate.id === task.id)!;
      assert.equal(stored.status, "done");
      assert.equal(stored.archived, true, "the move keeps the flag");
      // The redirected board still hides the archived task. The board draws
      // three active lanes and, with Show done on, its finished history; the
      // archived task appears in neither its displayed cards nor the finished
      // count the switch states.
      const board = await send(server.origin, { path: "/kanban", cookie: "devmesh_show_done=1" });
      assert.equal(board.status, 200);
      const boardReading = readKanban(board.body);
      assert.equal(boardReading.showDone?.enabled, true, "the remembered Show done choice is on");
      assert.equal(
        allCardIds(boardReading).includes(task.id),
        false,
        "no lane or revealed period displays the archived task",
      );
      assert.equal(boardReading.historyPeriods.some((period) => period.cards.some((card) => card.id === task.id)), false,
        "the revealed finished history holds no archived card");
      assert.equal(boardReading.showDone?.count, "0", "the finished count leaves the archived task out");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Navigation links
// ---------------------------------------------------------------------------

describe("board navigation", () => {
  it("offers the eight Workspace destinations, Tasks current on a board", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const expected = [
        ["Home", "/"],
        ["Search", "/search"],
        ["Due", "/due"],
        ["Clients", "/clients"],
        ["Tasks", "/tasks"],
        ["Work items", "/items"],
        ["Meetings", "/meetings"],
        ["Time", "/time"],
      ];
      for (const path of ["/", "/clients", `/clients/${h.client.id}/kanban`, `/engagements/${h.engagement.id}`]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        const shell = readShell(reply.body);
        // Each copy is read by its own Primary landmark: the board is a view of
        // Tasks, so a copy offers Tasks once and never a Kanban destination.
        for (const copy of shell.copies()) {
          assert.deepEqual(
            copy.workspace.map((link) => [link.label, link.href]),
            expected,
            `${path} carries the eight Workspace destinations in the ${copy.name} copy`,
          );
          assert.deepEqual(
            copy.archived.map((link) => [link.label, link.href]),
            [["Archived", "/archived"]],
            `${path} keeps Archived near the foot in the ${copy.name} copy`,
          );
        }
        // A board page itself marks Tasks alone, at the Tasks href.
        if (path.endsWith("/kanban")) {
          assert.deepEqual(shell.currentWorkspaces(), ["/tasks", "/tasks"]);
          assert.equal(shell.currentPlace("masthead"), "Tasks");
          assert.equal(shell.currentPlace("menu"), "Tasks");
        }
      }
    } finally {
      await server.close();
    }
  });

  it("links the hierarchy pages to their boards", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      // A second client with its own engagement and project, so each board's
      // scope selection is observable against a sibling.
      const second = await server.store.createClient({ name: "Second client" });
      const secondEngagement = await server.store.createEngagement({ clientId: second.id, name: "Elsewhere" });
      const secondProject = await server.store.createProject({
        engagementId: secondEngagement.id,
        name: "Away",
        status: "planned",
      });
      const task = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        projectId: h.project.id,
        title: "Kickoff",
        status: "open",
      });
      await server.store.createTask({
        clientId: second.id,
        engagementId: secondEngagement.id,
        projectId: secondProject.id,
        title: "Second client work",
        status: "open",
      });

      // Follow each record page's own rendered board link, never a guessed path.
      const records: Array<[string, string]> = [
        [`/clients/${h.client.id}`, `/clients/${h.client.id}/kanban`],
        [`/engagements/${h.engagement.id}`, `/engagements/${h.engagement.id}/kanban`],
        [`/projects/${h.project.id}`, `/projects/${h.project.id}/kanban`],
      ];
      const selected: string[] = [];
      for (const [record, boardHref] of records) {
        const page = await send(server.origin, { path: record });
        assert.equal(page.status, 200, record);
        const link = readShell(page.body)
          .page.links(readShell(page.body).main())
          .find((anchor) => anchor.href === boardHref);
        assert.ok(link !== undefined, `${record} renders its board link to ${boardHref}`);
        const boardPage = await send(server.origin, { path: boardHref });
        assert.equal(boardPage.status, 200, "the board destination serves that record's board");
        const shell = readShell(boardPage.body);
        // The shell's one heading is Kanban, and Tasks alone is the current
        // Workspace destination in both navigation copies.
        assert.deepEqual(shell.headings(), ["Kanban"], `${boardHref} carries one Kanban heading inside main`);
        assert.deepEqual(shell.currentWorkspaces(), ["/tasks", "/tasks"], `${boardHref} marks Tasks alone`);
        const board = readKanban(boardPage.body);
        const current = board.scopes.filter((scope) => scope.current);
        assert.equal(current.length, 1, `${boardHref} selects one scope`);
        assert.equal(current[0].href, boardHref, `${boardHref} selects its own scope`);
        selected.push(current[0].href);
        // The board shows this client's task alone, never the sibling's.
        const cards = board.lanes.flatMap((lane) => lane.cards);
        assert.deepEqual(cards.map((card) => card.title), ["Kickoff"], `${boardHref} shows the one in-scope card`);
        assert.equal(cards[0].id, task.id, `${boardHref} shows task-1`);
      }
      assert.deepEqual(
        selected,
        [`/clients/${h.client.id}/kanban`, `/engagements/${h.engagement.id}/kanban`, `/projects/${h.project.id}/kanban`],
        "each board keeps its own scope selected",
      );

      // Choosing Waiting and submitting the project board's own rendered move
      // form returns to that same board with the task in Waiting.
      const projectBoard = await send(server.origin, { path: `/projects/${h.project.id}/kanban` });
      const move = cardOfId(readKanban(projectBoard.body), task.id)!.move!;
      const form = { ...submittedValues(move), status: "waiting" };
      const moved = await send(server.origin, { method: "POST", path: move.action, form });
      assert.equal(moved.status, 303);
      assert.equal(redirectTarget(moved), `/projects/${h.project.id}/kanban`);
      const back = await send(server.origin, { path: redirectTarget(moved) });
      assert.equal(back.status, 200);
      assert.deepEqual(laneTaskIds(readKanban(back.body), "Waiting"), [task.id], "task-1 is in Waiting");
      assert.deepEqual(readShell(back.body).currentWorkspaces(), ["/tasks", "/tasks"], "the returned board still marks Tasks");
    } finally {
      await server.close();
    }
  });

  it("includes a waiting task in the client's current-task section and in counts", async () => {
    const server = await running();
    try {
      const h = await hierarchy(server.store);
      const waiting = await server.store.createTask({
        clientId: h.client.id,
        engagementId: h.engagement.id,
        title: "Waiting work",
        status: "waiting",
      });
      const overview = await send(server.origin, { path: `/clients/${h.client.id}` });
      assert.equal(overview.status, 200);
      const heading = "Current tasks";
      const start = overview.body.indexOf(`<h2>${escapeHtml(heading)}</h2>`);
      assert.ok(start >= 0, "the section heading is present");
      const section = overview.body.slice(start, overview.body.indexOf("</section>", start));
      assert.match(section, new RegExp(`href="/tasks/${waiting.id}"`));
      // The engagement tally includes the waiting task exactly once.
      assert.match(overview.body, /<strong>1<\/strong><span class="badge[^"]*"[^>]*>Waiting<\/span>/);
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The lane group, the priority glyph and the deadline foot as a reader meets them
// ---------------------------------------------------------------------------

/**
 * The board a reader meets on 5 December 2026: the D1 pair and one Open,
 * High-priority December task, all from the one unchanged store that also serves
 * `/due`. Both pages read the same fixed local noon, so their words, glyphs and
 * dates are compared without any clock drift between the two reads.
 */
async function decemberBoard(server: Running) {
  const client = await server.store.createClient({ name: "Northwind" });
  const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
  const base = { clientId: client.id, engagementId: engagement.id };
  const progress = await server.store.createTask({
    ...base,
    title: "Confirm the workshop agenda",
    status: "in_progress",
    priority: "normal",
    dueDate: "2026-12-09",
  });
  const waiting = await server.store.createTask({
    ...base,
    title: "Wait for the signed scope",
    status: "waiting",
    priority: "low",
    dueDate: "2026-12-12",
  });
  const open = await server.store.createTask({
    ...base,
    title: "Draft the quarterly plan",
    status: "open",
    priority: "high",
    dueDate: "2026-12-02",
  });
  return { client, engagement, progress, waiting, open };
}

/**
 * The workshop agenda's closed-face deadline badge keeps its compact horizontal
 * spacing at one viewport: exactly 4 px on either side of its text. A wider
 * spacing throws from here, whether or not the lane headings still group.
 */
async function assertFooterBadgePadding(view: BrowserPage, width: number, theme: "light" | "dark", taskId: string): Promise<void> {
  const date = boardCardOf(view, "in_progress", taskId)
    .locator('[data-field="face"] [data-field="date"]')
    .first();
  const badge = date.locator('[data-tone]').first();
  const badgeCss = await computedStyle(badge, ["padding-left", "padding-right"]);
  for (const side of ["padding-left", "padding-right"] as const) {
    const value = badgeCss[side];
    assert.ok(value !== undefined,
      `the workshop agenda footer badge states its ${side} at ${width} px in ${theme}`);
    assert.equal(computedPixel(value!, `${side} at ${width} px in ${theme}`), 4,
      `the workshop agenda footer badge keeps its compact ${side} at ${width} px in ${theme}`);
  }
}

describe("the board's priority glyph, lane group and deadline foot", () => {
  it("D1: matches the board's priority glyph and word to the same record's Due row", async () => {
    const restore = withSystemClock(() => new Date(2026, 11, 5, 12, 0, 0));
    try {
      const server = await running();
      try {
        const seeded = await decemberBoard(server);
        const board = readKanban((await send(server.origin, { path: "/kanban" })).body);
        const due = readDue((await send(server.origin, { path: "/due" })).body);
        // Normal is checked first: on incoming main the board drew the Low bars
        // beside Normal, so this pair is the regression the repair is about.
        const cases = [
          [seeded.progress.id, "Normal", "flag"],
          [seeded.waiting.id, "Low", "low"],
          [seeded.open.id, "High", "high"],
        ] as const;
        for (const [id, word, glyph] of cases) {
          const card = cardOfId(board, id);
          assert.ok(card !== undefined, `${word} card is on the board`);
          const row = due.row(id);
          assert.ok(row !== undefined, `${word} task has a Due row`);
          const priority = row.field("Priority");
          assert.ok(priority !== undefined, `${word} Due row prints its priority`);
          assert.equal(priority.text, card.priority, `${word} Due row prints the same word as the board`);
          assert.equal(card.priority, word, `the board names ${word}`);
          assert.equal(card.priorityGlyph, glyph, `the board draws ${glyph} beside ${word}`);
          assert.equal(priority.glyph, glyph, `the Due row draws ${glyph} beside ${word}`);
          assert.equal(
            card.priorityGlyph,
            priority.glyph,
            `the board and Due draw the same glyph for ${word}`,
          );
        }
      } finally {
        await server.close();
      }
    } finally {
      restore();
    }
  });

  it("D2: groups each lane's dot, words and count at the leading edge and fits one dated footer", async () => {
    const restore = withSystemClock(() => new Date(2026, 11, 5, 12, 0, 0));
    try {
      const server = await running();
      try {
        const seeded = await decemberBoard(server);
        const html = (await send(server.origin, { path: "/kanban" })).body;
        const board = readKanban(html);
        // The three active lanes keep their order, their displayed counts and their
        // membership, including the empty Done lane's zero.
        assert.deepEqual(
          board.lanes.map((lane) => [lane.name, lane.count]),
          [["Open", 1], ["In progress", 1], ["Waiting", 1]],
        );
        assert.deepEqual(laneTaskIds(board, "Open"), [seeded.open.id]);
        assert.deepEqual(laneTaskIds(board, "In progress"), [seeded.progress.id]);
        assert.deepEqual(laneTaskIds(board, "Waiting"), [seeded.waiting.id]);
        assert.deepEqual(laneTaskIds(board, "Done"), [], "the active board draws no Done lane");
        // Every dated footer reads its full day, carries that day machine-readably
        // and prints the urgency its own status and date earn.
        const footers = [
          [seeded.open.id, "Wed 2 Dec 2026", "2026-12-02", "Overdue", "danger"],
          [seeded.progress.id, "Wed 9 Dec 2026", "2026-12-09", "Due soon", "info"],
          [seeded.waiting.id, "Sat 12 Dec 2026", "2026-12-12", "Due soon", "info"],
        ] as const;
        for (const [id, day, datetime, word, tone] of footers) {
          const card = cardOfId(board, id);
          assert.ok(card !== undefined, `${day} card is on the board`);
          assert.equal(card.date, `${day} ${word}`, `the footer reads ${day} and ${word}`);
          assert.equal(card.day, datetime, "the footer date is machine-readable");
          assert.equal(card.attention, word, `the chip says ${word}`);
          assert.equal(card.attentionTone, tone, `the chip takes the ${tone} tone`);
          // The deadline badge is independent of the workflow: the Waiting card's
          // Due soon chip keeps the information tone, not the waiting tone.
          assert.equal(card.faceBadges.length, 1, "the closed face carries only its deadline chip");
        }
        // The heading group holds together at the phone and the laptop width, in
        // both themes, and the tally stays a separate box beside the words. The
        // board is measured live in Chromium, in the served document, inside the
        // Board panel's own group.
        for (const width of [390, 1366]) {
          for (const theme of ["light", "dark"] as const) {
            const visited = await visitedTitleInks(
              browserFixture,
              { origin: server.origin, path: "/kanban" },
              { width, theme },
              [
                { lane: "waiting", id: seeded.waiting.id },
                { lane: "open", id: seeded.open.id },
              ],
            );
            await onBoard(server.origin, width, theme, async (view) => {
              const tokens = await boardTokens(view);
              const dots = new Map<string, string>();
              for (const kind of ["open", "in_progress", "waiting"]) {
                const group = await laneHeadingOf(view, kind);
                assert.equal(group.atLeadingEdge, true, `${kind} heading groups at ${width} px in ${theme}`);
                assert.ok(sameComputedColor(group.nameInk, tokens.text),
                  `${kind} words keep ordinary ink at ${width} px in ${theme}`);
                assert.ok(sameComputedColor(group.countInk, tokens.muted),
                  `${kind} tally keeps its quiet ink at ${width} px in ${theme}`);
                dots.set(kind, group.dotInk);
              }
              // Each lane's dot keeps its own status tone, so the four are told
              // apart by colour as well as by their words, and each names the
              // theme's own tone.
              assert.ok(sameComputedColor(dots.get("open")!, tokens.muted),
                `Open dot is neutral at ${width} px in ${theme}`);
              assert.ok(sameComputedColor(dots.get("in_progress")!, tokens.info),
                `In progress dot is blue at ${width} px in ${theme}`);
              assert.ok(sameComputedColor(dots.get("waiting")!, tokens.warning),
                `Waiting dot is amber at ${width} px in ${theme}`);
              assert.equal(new Set(dots.values()).size, 3, `the three active status dots differ in ${theme}`);

              // The Waiting card's title carries the waiting ink before and after
              // a visit; every other title keeps the ordinary text ink.
              const waitingAnchor = boardCardOf(view, "waiting", seeded.waiting.id)
                .locator('[data-field="face"] [data-field="title"] a')
                .first();
              const waitingRest = (await restingStyle(view, waitingAnchor, ["color"]))["color"] ?? "";
              assert.ok(sameComputedColor(waitingRest, tokens.warning),
                `Waiting title takes the waiting ink at ${width} px in ${theme}`);
              assert.ok(sameComputedColor(visited.get(seeded.waiting.id) ?? "", tokens.warning),
                `visited Waiting title keeps it at ${width} px in ${theme}`);
              const openAnchor = boardCardOf(view, "open", seeded.open.id)
                .locator('[data-field="face"] [data-field="title"] a')
                .first();
              const openRest = (await restingStyle(view, openAnchor, ["color"]))["color"] ?? "";
              assert.ok(sameComputedColor(openRest, tokens.text),
                `an ordinary title keeps text ink at ${width} px in ${theme}`);
              assert.ok(sameComputedColor(visited.get(seeded.open.id) ?? "", tokens.text),
                `a visited ordinary title keeps text ink at ${width} px in ${theme}`);
              assert.ok(!sameComputedColor(openRest, waitingRest),
                `the Waiting cue is distinguishable at ${width} px in ${theme}`);

              // The workshop agenda's closed-face dated footer keeps its compact
              // badge spacing: exactly 4 px on either side of the badge text at
              // every width and theme, with the day and the Due soon badge
              // sharing one line at the laptop width.
              const date = boardCardOf(view, "in_progress", seeded.progress.id)
                .locator('[data-field="face"] [data-field="date"]')
                .first();
              const badge = date.locator('[data-tone]').first();
              await assertFooterBadgePadding(view, width, theme, seeded.progress.id);
              if (width === 1366) {
                const [dateBox, badgeBox] = await Promise.all([
                  renderedBox(date, "workshop agenda dated footer"),
                  renderedBox(badge, "workshop agenda deadline badge"),
                ]);
                assert.ok(
                  Math.abs(dateBox.bottom - badgeBox.bottom) <= badgeBox.height + LAYOUT_EPSILON,
                  `${theme}: the date and its Due soon badge share one line at 1366 px`,
                );
                assert.ok(badgeBox.top < dateBox.bottom - LAYOUT_EPSILON,
                  `${theme}: the badge sits on the dated footer's own line`);
              }
            });
          }
        }
      } finally {
        await server.close();
      }
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Route table wiring (no store writes)
// ---------------------------------------------------------------------------

describe("board route table", () => {
  it("rejects a wider footer badge padding independently of the lane heading alignment", async () => {
    // The footer badge's compact padding is its own requirement: a disposable
    // page that restores the wider shared badge padding at the dated footer
    // fails the footer assertion while the lane headings still group at the
    // leading edge.
    const restore = withSystemClock(() => new Date(2026, 11, 5, 12, 0, 0));
    try {
      const server = await running();
      try {
        const seeded = await decemberBoard(server);
        await onBoard(server.origin, 1366, "light", async (view) => {
          await view.addStyleTag({
            content: ".board-card [data-field=face] [data-field=date] .badge.badge{padding-left:var(--space-2);padding-right:var(--space-2)}",
          });
          await view.evaluate(async () => {
            await document.fonts.ready;
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            });
          });
          // The lane heading still groups at the leading edge, so the footer
          // failure below cannot be caused by the heading alignment.
          const heading = await laneHeadingOf(view, "in_progress");
          assert.equal(heading.atLeadingEdge, true, "the heading still groups under the wider footer padding");
          await assert.rejects(
            () => assertFooterBadgePadding(view, 1366, "light", seeded.progress.id),
            /keeps its compact padding-(left|right)/,
            "the wider footer padding fails the compact-padding assertion on its own",
          );
        });
      } finally {
        await server.close();
      }
    } finally {
      restore();
    }
  });

  it("exposes a GET board and a POST move route and routes them by method", async () => {
    const store = await openStore(tempDir());
    try {
      const table = kanbanRoutes(store);
      for (const pattern of ["/kanban", "/clients/:id/kanban", "/engagements/:id/kanban", "/projects/:id/kanban"] as const) {
        assert.equal(routeForKanbanPattern(table, pattern, "GET")?.method, "GET", pattern);
        assert.equal(routeForKanbanPattern(table, pattern, "POST"), undefined, pattern);
      }
      // The move route is POST-only.
      assert.equal(routeForKanbanPattern(table, "/tasks/:id/move", "GET"), undefined);
      assert.equal(routeForKanbanPattern(table, "/tasks/:id/move", "POST")?.method, "POST");
    } finally {
      await store.close();
    }
  });
});
