/**
 * The two surfaces that show a task's facts — Home and every board — read as
 * the operator reads them: over the registered loopback HTTP routes, at one
 * fixed local day, from synthetic data.
 *
 * Every assertion is made against the rendered document: one compact list row
 * per selected record, the shared status badge with its human wording, the
 * plain priority and kind text, the semantic `time` elements behind every
 * date, the escaped stored owner and the actual ancestry links. The reference
 * day is fixed at 2028-03-01 through the one system clock the pages read, so a
 * due date of 2028-02-29 is literally yesterday and 2028-03-08 is the last day
 * of the +7 day window.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  boardTokens,
  boardTracksIn,
  cardLayoutOf,
  cardOfId,
  laneHeadingOf,
  laneNamed,
  laneOfTask,
  laneTaskIds,
  readKanban,
  submittedValues,
  type BoardCard,
  type BoardLane,
} from "./kanban-page.ts";
import {
  browserStyles,
  computedTokens,
  focusedStyle,
  hoverStyle,
  launchChromium,
  renderedBox,
  restingStyle,
  sameComputedColor,
  type BrowserFixture,
  type BrowserPage,
} from "./browser-styles.ts";
import { readCollection } from "./collection-page.ts";
import { parseForm, unescapeHtml } from "./fixtures/transcript-http.ts";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { renderBoard } from "../src/kanban-pages.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import {
  homeGroup,
  homeGroupId,
  homeGroupTitle,
  homeLayout,
  homeAgendaLayout,
  homeEmptySentence,
  homeActionsOf,
  homeGroupOf,
  homeIndicatorTone,
  readHome,
  homeField,
  homeFieldNames,
  homeRange,
  homeCounts,
  homeIdsOf,
  homeRowsOf,
  homeText,
  homeTone,
  homeDay,
  homeCard,
  cardLandsOn,
} from "./home-groups.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";
import { readRecord } from "./record-page.ts";
import { ClientPage } from "./client-page.ts";

// ---------------------------------------------------------------------------
// The temporary workspaces and the fixed clock
// ---------------------------------------------------------------------------

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

/** Chromium's serializer for the featured navy `#27386b` and the on-nav white `#ffffff`. */
const NAVY = "rgb(39, 56, 107)";
const WHITE = "rgb(255, 255, 255)";

/** Run one callback against a live route of this file's running server. */
async function onRoute<T>(
  origin: string,
  path: string,
  width: number,
  theme: "light" | "dark",
  run: (view: BrowserPage) => Promise<T>,
): Promise<T> {
  return await browserFixture.withPage({ origin, path }, { width, theme }, run);
}

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "home-board-ui-"));
  roots.push(dir);
  return dir;
}

/** A clock pinned at midday on 2028-03-01, so no time zone can move the day. */
function fixedClock(): () => Date {
  return () => new Date(2028, 2, 1, 12, 0, 0);
}

/**
 * Install one fixed system clock by replacing the global `Date` with a
 * subclass that answers the injected instant for every no-argument
 * construction and for `Date.now()`. Every read is counted, so a board that
 * reads the day more than once is visible.
 */
function withSystemClock(read: () => Date, onRead?: () => void): () => void {
  const Real = Date;
  class FixedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        onRead?.();
        super(read().getTime());
      } else {
        super(...(args as [number]));
      }
    }

    static override now(): number {
      onRead?.();
      return read().getTime();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  return () => {
    globalThis.Date = Real;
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
  readonly form?: Record<string, string>;
  readonly cookie?: string;
}

/** Send one request over loopback HTTP with the canonical Host header. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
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
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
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

/** Start the real registered routes over an on-disk store on an ephemeral port. */
async function running(options: { readonly now?: () => Date; readonly onRead?: () => void } = {}): Promise<Running> {
  const restore = options.now === undefined ? () => {} : withSystemClock(options.now, options.onRead);
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
      restore();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading a rendered document
// ---------------------------------------------------------------------------

/** One board lane, from its named header to the close of its section. */
function columnOf(document: string, heading: string): string {
  const at = document.indexOf(`<span data-field="lane-name">${escapeHtml(heading)}</span>`);
  assert.ok(at >= 0, `the board shows the ${heading} lane`);
  const start = document.lastIndexOf('<section class="board-column', at);
  assert.ok(start >= 0, "the heading sits inside its lane");
  const end = document.indexOf("</section>", at);
  return document.slice(start, end < 0 ? undefined : end);
}


/** The title element id each card carries and the form that names it. */
function titleIdsOf(cards: readonly string[]): string[] {
  return cards.map((card) => {
    const match = /<h3 class="card-title"[^>]*id="([^"]+)">/.exec(card);
    assert.notEqual(match, null, "each card names its own title element");
    return match![1];
  });
}

/** The hidden and chosen controls of the first move form inside `scope`. */
function moveFormOf(scope: string): {
  readonly action: string;
  readonly method: string;
  readonly controls: Map<string, string>;
  readonly text: string;
} {
  const at = scope.search(/<form class="move-form"/);
  assert.ok(at >= 0, "a move form is rendered");
  const text = scope.slice(at, scope.indexOf("</form>", at) + "</form>".length);
  // The emitted form's own markup goes through the fixture's existing form
  // reader, so the action and the enabled control values that are submitted are
  // exactly the ones a browser would submit, never a re-derived copy.
  const form = parseForm(text);
  const controls = new Map<string, string>();
  for (const [name, control] of form.controls) {
    if (control.enabled) controls.set(name, control.value);
  }
  return { action: form.action, method: form.method, controls, text };
}

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

interface Seeded {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly reviewId: string;
  readonly projectlessId: string;
  readonly soonId: string;
  readonly endOfWindowId: string;
  readonly laterId: string;
  readonly undatedId: string;
  readonly followUpId: string;
  readonly waitingItemId: string;
  readonly onHoldId: string;
}

/**
 * One workspace for the row-and-badge cases: an in-progress high task owned by
 * `on_hold & Co` and due yesterday (the leap day), a projectless high task due
 * soon, a task due inside the window, one due past it, an undated high task,
 * the two open items whose kinds have their own sections and an on-hold
 * engagement.
 */
async function seedRows(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Northwind & Sons" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Rollout" });
  const base = { clientId: client.id, engagementId: engagement.id };
  const review = await store.createTask({
    ...base,
    projectId: project.id,
    title: "Review <A>",
    status: "in_progress",
    priority: "high",
    owner: "on_hold & Co",
    dueDate: "2028-02-29",
  });
  const projectless = await store.createTask({
    ...base,
    title: "Projectless high",
    status: "open",
    priority: "high",
    owner: "Ada",
  });
  const soon = await store.createTask({
    ...base,
    title: "Due March 1",
    status: "in_progress",
    priority: "normal",
    owner: "Bo",
    dueDate: "2028-03-01",
  });
  const endOfWindow = await store.createTask({
    ...base,
    title: "Due March 8",
    status: "open",
    priority: "normal",
    owner: "Bo",
    dueDate: "2028-03-08",
  });
  const later = await store.createTask({
    ...base,
    title: "Due March 9",
    status: "open",
    priority: "high",
    owner: "Bo",
    dueDate: "2028-03-09",
  });
  const undated = await store.createTask({
    ...base,
    title: "Undated high",
    status: "open",
    priority: "high",
    owner: "Bo",
  });
  const followUp = await store.createItem({ ...base, kind: "follow_up", title: "Chase <it>", state: "open" });
  const waitingItem = await store.createItem({ ...base, kind: "waiting", title: "Wait on_review", state: "open" });
  const onHold = await store.createEngagement({ clientId: client.id, name: "Paused work", status: "on_hold" });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    reviewId: review.id,
    projectlessId: projectless.id,
    soonId: soon.id,
    endOfWindowId: endOfWindow.id,
    laterId: later.id,
    undatedId: undated.id,
    followUpId: followUp.id,
    waitingItemId: waitingItem.id,
    onHoldId: onHold.id,
  };
}

/** One task on one board, in a state chosen by the caller. */
interface BoardSeed {
  readonly taskId: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  /** The waiting task dated yesterday, whose deadline is overdue. */
  readonly waitingOverdueId: string;
  /** The in-progress task dated inside the seven-day window. */
  readonly dueSoonId: string;
  /** The done task dated yesterday, which earns no deadline badge. */
  readonly doneId: string;
}

/** A board fixture: a waiting overdue task, a due-soon unfinished one and a done one dated yesterday. */
async function seedBoard(store: Store): Promise<BoardSeed> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Phase" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Waiting overdue",
    status: "waiting",
    priority: "high",
    owner: "Sam",
    dueDate: "2028-02-29",
  });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Due soon",
    status: "in_progress",
    priority: "normal",
    owner: "",
    dueDate: "2028-03-05",
  });
  const done = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Finished",
    status: "done",
    priority: "low",
    owner: "Sam",
    dueDate: "2028-02-29",
  });
  const snapshot = store.snapshot();
  const byTitle = (title: string): string => snapshot.tasks.find((one) => one.title === title)!.id;
  return {
    taskId: task.id,
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    waitingOverdueId: task.id,
    dueSoonId: byTitle("Due soon"),
    doneId: done.id,
  };
}

// ---------------------------------------------------------------------------
// Home: rows, badges and dates
// ---------------------------------------------------------------------------

describe("home rows: the same task facts as one compact row", () => {
  it("shows the leap-day row once per qualifying section with escaped title, owner, badge, plain priority and semantic date", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(server.store);
      const reply = await send(server.origin, { path: "/" });
      assert.equal(reply.status, 200);
      const document = reply.body;
      assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
      assert.doesNotMatch(document, /<script\b/);
      assert.doesNotMatch(document, /\son[a-z]+="/);

      const home = readHome(document);
      // Each task is shown once, in the first attention group it qualifies for.
      assert.deepEqual(homeIdsOf(home, "Overdue tasks"), [seeded.reviewId], "Review <A> appears once in Overdue tasks");
      // Once in the agenda and once as the recent-activity target: two rows,
      // each linking the record once, found through the page's own readers.
      const reviewRows = titleRows(home, `/tasks/${seeded.reviewId}`);
      assert.equal(reviewRows.length, 2, "once in attention and once in the journal");
      for (const one of reviewRows) {
        assert.deepEqual(
          one.links.filter((link) => link.text === "Review <A>").map((link) => link.href),
          [`/tasks/${seeded.reviewId}`],
          "each row's title links the record once",
        );
      }
      // The dated review task is not repeated in the high-priority group.
      assert.ok(!homeIdsOf(home, "High-priority tasks").includes(seeded.reviewId), "the review task is not repeated in High-priority tasks");
      const review = homeRowsOf(home, "Overdue tasks")[0];
      // The title reads as its stored words, escaped on the page.
      assert.ok(review.outer.includes(escapeHtml("Review <A>")), "the title is escaped text, never markup");
      assert.ok(!review.outer.includes("<A>"), "the title's angle brackets never become markup");
      // Status is the shared info badge with its human wording and its tone.
      assert.equal(homeText(review, "status"), "In progress");
      assert.equal(homeTone(review, "status"), "info");
      assert.equal(homeFieldNames(review).filter((name) => name === "status").length, 1, "one status fact");
      // Priority is plain enum wording beside a glyph, never a status badge.
      assert.equal(homeText(review, "priority"), "High priority");
      // The stored owner is literal text, its underscore and ampersand kept.
      assert.equal(homeText(review, "owner"), "on_hold & Co", "the owner survives literally");
      // The date is one semantic day: the exact stored day and a compact written form.
      assert.equal(homeDay(review), "2028-02-29");
      assert.equal(homeText(review, "date"), "29 Feb");
      // The actual client, engagement and project, each linked.
      assert.ok(review.links.some((one) => one.href === `/clients/${seeded.clientId}` && one.text === "Northwind & Sons"), "client link");
      assert.ok(review.links.some((one) => one.href === `/engagements/${seeded.engagementId}` && one.text === "Retainer"), "engagement link");
      assert.ok(review.links.some((one) => one.href === `/projects/${seeded.projectId}` && one.text === "Rollout"), "project link");
      assert.deepEqual(
        review.links.filter((one) => one.href.startsWith("/clients/") || one.href.startsWith("/engagements/") || one.href.startsWith("/projects/")).map((one) => one.text),
        ["Northwind & Sons", "Retainer", "Rollout"],
        "the ancestry reads client, engagement, project in order",
      );

      // A projectless row invents no project link.
      const projectless = homeRowsOf(home, "High-priority tasks").find((one) => one.id === seeded.projectlessId);
      assert.notEqual(projectless, undefined, "the projectless task keeps its own row");
      assert.ok(!projectless!.links.some((one) => one.href.startsWith("/projects/")), "a projectless task has no project link");
      assert.equal(homeText(projectless!, "date"), "No due date", "an undated task says so");
      assert.equal(homeDay(projectless!), "", "an undated task carries no day");
      assert.ok(!projectless!.fields.some((one) => one.name === "status" && ["danger", "warning"].includes(homeTone(projectless!, "status"))), "an undated task has no attention badge");
    } finally {
      await server.close();
    }
  });

  it("renders the introduction day and both range endpoints as separate semantic dates", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      // The introduction names the request-local day in long English form.
      assert.ok(
        document.includes('<time datetime="2028-03-01">Wednesday, 1 March 2028</time>'),
        "the introduction names the day readably",
      );
      // The redundant dated count line is gone; the tiles carry the counts.
      assert.ok(!document.includes('class="due-summary"'), "no dated count line is drawn");
      const home = readHome(document);
      // The overdue range runs from the first selected overdue task through
      // yesterday; the due-soon range runs today through today + 7.
      assert.deepEqual(homeRange(home, "Overdue tasks").days, ["2028-02-29", "2028-02-29"]);
      assert.equal(homeRange(home, "Overdue tasks").text, "29 Feb\u201329 Feb", "the overdue band names its own range compactly");
      assert.deepEqual(homeRange(home, "Tasks due soon").days, ["2028-03-01", "2028-03-08"]);
      assert.equal(homeRange(home, "Tasks due soon").text, "1 Mar 2028 \u2013 8 Mar 2028", "the due-soon band names its whole window in full dates");
      // Both in-range tasks are unfinished and their dates are inside the band.
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [seeded.soonId, seeded.endOfWindowId]);
      assert.deepEqual(
        homeRowsOf(home, "Tasks due soon").map((row) => [homeDay(row), homeText(row, "date")]),
        [["2028-03-01", "Today \u00b7 1 Mar"], ["2028-03-08", "8 Mar"]],
        "each row names its own date",
      );
      // A task due past the horizon carries no attention badge, and one due
      // inside the window does; both are dated.
      const laterRow = homeRowsOf(home, "High-priority tasks").find((one) => one.id === seeded.laterId);
      assert.notEqual(laterRow, undefined, "the March 9 task is listed as high priority");
      assert.equal(homeDay(laterRow!), "2028-03-09");
      assert.equal(homeText(laterRow!, "date"), "9 Mar");
      assert.ok(!["danger", "warning"].includes(homeTone(laterRow!, "status")), "a later task has no attention badge");
      // The tiles count the whole selection, not the displayed rows.
      assert.deepEqual(homeCounts(home), [1, 2, 0], "the tiles count the whole selection");
      // Every summary tile reaches a fragment in this page, or stays inert.
      assert.deepEqual(home.cards.map((one) => one.card), ["overdue", "due", "waiting"], "Overdue, Due soon, Waiting");
      assert.equal(homeCard(home, "overdue")!.href, "#overdue");
      assert.equal(homeCard(home, "due")!.href, "#due-soon");
      assert.equal(homeCard(home, "waiting")!.href, "", "an empty Waiting tile is inert");
      void seeded;
    } finally {
      await server.close();
    }
  });

  it("shows plain kind text and state badges for items and the stored engagement status", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      const followUps = homeRowsOf(home, "Open follow-ups");
      assert.deepEqual(followUps.map((one) => one.id), [seeded.followUpId]);
      assert.equal(homeText(followUps[0]!, "priority"), "Follow-up", "the kind is plain text");
      assert.equal(homeText(followUps[0]!, "status"), "Open");
      assert.equal(homeTone(followUps[0]!, "status"), "neutral", "an open follow-up is neutral");
      const waitingItems = homeRowsOf(home, "Open waiting items");
      assert.deepEqual(waitingItems.map((one) => one.id), [seeded.waitingItemId]);
      assert.equal(homeText(waitingItems[0]!, "priority"), "Waiting", "the waiting kind is plain text");
      assert.equal(homeText(waitingItems[0]!, "status"), "Open");
      assert.equal(homeTone(waitingItems[0]!, "status"), "neutral", "an open waiting item is neutral");
      assert.equal(homeText(waitingItems[0]!, "title"), "Wait on_review", "a stored underscore survives literally");
      // The item detail pages carry the same state as their own visible badge,
      // read from each detail's own State fact: the word and its tone together.
      for (const [id, kind] of [
        [seeded.followUpId, "Follow-up"],
        [seeded.waitingItemId, "Waiting"],
      ] as const) {
        const detail = await send(server.origin, { path: `/items/${id}` });
        assert.equal(detail.status, 200);
        const page = new Page(detail.body);
        // Each detail's own labelled State fact carries one badge: the word a
        // person reads and the tone it means, read from that same element.
        const state = readRecord(detail.body).fact("State");
        assert.equal(state.text, "Open", `${kind} states its Open wording in its own State fact`);
        const badge = new Page(state.value).withAttr("data-tone")[0];
        assert.equal(visibleText(badge), "Open", `${kind} badges Open in its State fact`);
        assert.equal(attrOf(badge, "data-tone"), "neutral", `${kind} carries the neutral tone with that word`);
        assert.ok(page.elements.some((element) => visibleText(element) === kind), `${kind} is the detail page's own kind wording`);
      }
      // An on-hold engagement is a warning badge with its human wording.
      const engagements = home.engagementRows;
      const onHold = engagements.find((one) => one.id === seeded.onHoldId);
      assert.notEqual(onHold, undefined, "the on-hold engagement is listed");
      assert.equal(homeText(onHold!, "status"), "On hold");
      assert.equal(homeTone(onHold!, "status"), "warning");
      assert.equal(homeField(onHold!, "status").text.includes("on_hold"), false, "the stored token never reaches the reader");
    } finally {
      await server.close();
    }
  });

  it("keeps the populated groups in order, the row structure and the one attention sentence", async () => {
    const populated = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(populated.store);
      const document = (await send(populated.origin, { path: "/" })).body;
      const home = readHome(document);
      // Only the groups with a displayed row are drawn: each task appears once,
      // in the first qualifying group, and empty groups are suppressed.
      assert.deepEqual(home.groupOrder, [
        "overdue",
        "due-soon",
        "high-priority",
        "waiting-items",
        "follow-ups",
        "recent-activity",
        "engagements",
      ]);
      assert.deepEqual(
        home.groups.map((one) => homeGroupTitle(one.id)),
        ["Overdue tasks", "Tasks due soon", "High-priority tasks", "Open waiting items", "Open follow-ups"],
        "each group is drawn under its own selector name",
      );
      assert.deepEqual(
        home.groups.map((one) => one.heading),
        ["Overdue", "Due soon", "High-priority tasks", "Open waiting items", "Open follow-ups"],
        "each group's band carries the name the reference gives it",
      );
      for (const title of ["Tasks due soon", "Open follow-ups", "Open waiting items"]) {
        // One list per group, holding exactly the records that group's own
        // hooks name, each once.
        const rows = homeRowsOf(home, title);
        assert.ok(rows.length > 0, `${title} holds its rows`);
        assert.deepEqual(
          rows.map((row) => row.id),
          rows.map((row) => row.id).filter((id, at, all) => all.indexOf(id) === at),
          `${title} shows each of its records once`,
        );
      }
      // The two secondary panels are named sections of their own, each with its
      // own heading and its own rows read from their own hooks.
      assert.deepEqual(home.panels.map((one) => one.panel), ["activity", "engagements"], "two companion panels");
      assert.equal(home.panels[0]!.heading, "Recent activity");
      assert.ok(home.panels[0]!.rows.length > 0, "the journal lists its rows");
      assert.equal(home.panels[1]!.heading, "Engagements in progress");
      assert.ok(home.panels[1]!.rows.length > 0, "the engagements panel lists its rows");
      // The overdue review task leads, because it is the first group it qualifies for.
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [seeded.soonId, seeded.endOfWindowId]);
      assert.deepEqual(homeIdsOf(home, "Open follow-ups"), [seeded.followUpId]);
      assert.deepEqual(homeIdsOf(home, "Open waiting items"), [seeded.waitingItemId]);
      assert.deepEqual(homeIdsOf(home, "High-priority tasks"), [
        seeded.laterId,
        seeded.projectlessId,
        seeded.undatedId,
      ]);
      assert.deepEqual(home.engagementRows.map((one) => one.id), [seeded.onHoldId, seeded.engagementId]);
      // No empty group heading and no empty-state sentence is drawn at all.
      assert.equal(homeEmptySentence(home), "", "a populated agenda states no empty case");
      assert.ok(!document.includes("Nothing needs attention here."));
      assert.ok(!document.includes("Nothing needs attention."));
      assert.ok(!document.includes("Browse clients"));
    } finally {
      await populated.close();
    }
    // And an empty workspace draws one sentence and no group at all.
    const empty = await running({ now: fixedClock() });
    try {
      const document = (await send(empty.origin, { path: "/" })).body;
      const emptyHome = readHome(document);
      // No group heading is drawn, and the agenda states its empty case once.
      assert.deepEqual(emptyHome.groupOrder, [], "an empty workspace draws no group");
      assert.deepEqual(emptyHome.groups, [], "and no group band either");
      assert.equal(homeEmptySentence(emptyHome), "Nothing needs attention.", "the agenda states its empty case");
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "exactly one attention sentence");
      // The main introduction keeps its heading, its calendar day and its start.
      const main = emptyHome.page.byId("main");
      assert.notEqual(main, undefined, "the page carries its main landmark");
      const headings = emptyHome.page.descendants(main).filter((one) => one.tag === "h1");
      assert.equal(headings.length, 1, "one page heading inside main");
      assert.equal(visibleText(headings[0]), "Workspace overview", "the introduction's heading");
      const day = emptyHome.page.descendants(main).find((one) => one.tag === "time");
      assert.equal(visibleText(day), "Wednesday, 1 March 2028", "the introduction names the day readably");
      assert.equal(attrOf(day, "datetime"), "2028-03-01", "and carries it as one semantic date");
      const addTask = emptyHome.page.links(main).filter((one) => visibleText(one).trim() === "Add task");
      assert.equal(addTask.length, 1, "Home offers one Add task start");
      assert.equal(addTask[0]!.href, "/new/task", "and it leads to the task chooser");
      // The three tiles print their zero counts and name their own labels, and
      // no separate dated count line stands beside them.
      assert.deepEqual(homeCounts(emptyHome), [0, 0, 0], "the three tiles print zero");
      assert.deepEqual(
        emptyHome.cards.map((one) => one.label),
        ["Overdue task", "Due soon", "Waiting task"],
        "each tile names its own tally",
      );
      assert.ok(!document.includes('class="due-summary"'), "no dated count line is drawn");
      // No redundant empty-state sentence is drawn beside the agenda's own.
      assert.ok(!document.includes("No recorded activity yet."));
      // The navigation keeps its live Due destination even with nothing to count.
      assert.ok(
        emptyHome.page.elements.some(
          (one) => one.tag === "a" && one.href === "/due" && visibleText(one).includes("Due"),
        ),
        "the live Due destination stays in the navigation",
      );
    } finally {
      await empty.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Home: recent activity
// ---------------------------------------------------------------------------

describe("home recent activity: past-tense actions and full instants", () => {
  it("words each typed action and renders the stored instant as a machine-readable time", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Phase" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Original",
        dueDate: "2028-03-09",
      });
      await server.store.updateTask(task.id, { title: "Edited" });
      await server.store.setArchived("task", task.id, true);
      await server.store.setArchived("task", task.id, false);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      const rows = home.panels.find((one) => one.panel === "activity")!.rows;
      assert.ok(rows.length >= 4, "every recorded event is listed");
      const byAction = (label: string): typeof rows => rows.filter((one) => homeText(one, "action") === label);
      for (const [label, action] of [
        ["Created", "create"],
        ["Changed title", "edit"],
        ["Archived", "archive"],
        ["Restored", "restore"],
      ] as const) {
        const matching = byAction(label);
        assert.ok(matching.length >= 1, `${action} reads ${label}`);
        if (action !== "create") assert.equal(matching.length, 1, `${action} reads ${label} exactly once`);
        const row = action === "create" ? matching.find((one) => homeText(one, "title") === "Edited")! : matching[0];
        assert.notEqual(row, undefined, `${label} row names the task`);
        assert.equal(homeText(row!, "title"), "Edited", `${label} reads its target`);
        assert.ok(row!.links.some((one) => one.href === `/tasks/${task.id}` && one.text === "Edited"), `${label} links its target`);
        assert.ok(row!.links.some((one) => one.href === `/clients/${client.id}` && one.text === "Acme"), `${label} links its client`);
        assert.ok(row!.links.some((one) => one.href === `/engagements/${engagement.id}` && one.text === "Delivery"), `${label} links its engagement`);
        assert.equal(homeText(row!, "ancestry"), "Acme \u00b7 Delivery", `${label} reads its client and engagement names, joined once`);
      }
      // Every row carries its full stored instant and a relative age, never an
      // absolute UTC clock, as its visible text.
      for (const row of rows) {
        const at = homeField(row, "meta").datetime;
        assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "each activity row carries its stored instant");
        const meta = homeText(row, "meta");
        const separator = `${homeText(row, "action")} \u00b7 `;
        assert.ok(meta.startsWith(separator), "the row leads with its own action and one separator");
        const age = meta.slice(separator.length);
        assert.match(age, /^(just now|in \d+ (min|hr|days?)|\d+ (min|hr|days?) ago)$/);
        assert.doesNotMatch(age, /UTC/, "the visible timestamp carries no absolute UTC clock");
      }
      // Every specified instant renders exactly against one request clock,
      // matched by its full original datetime wherever in the feed it sits.
      const now = new Date("2026-12-04T12:00:00.000Z");
      const examples: readonly (readonly [string, string])[] = [
        ["2026-12-04T11:59:00.001Z", "just now"],
        ["2026-12-04T11:59:00.000Z", "1 min ago"],
        ["2026-12-04T11:00:00.001Z", "59 min ago"],
        ["2026-12-04T11:00:00.000Z", "1 hr ago"],
        ["2026-12-03T12:00:00.000Z", "1 day ago"],
        ["2026-12-02T12:00:00.000Z", "2 days ago"],
        ["2026-12-04T12:00:59.999Z", "just now"],
        ["2026-12-04T12:02:00.000Z", "in 2 min"],
        ["2026-12-06T12:00:00.000Z", "in 2 days"],
      ];
      const planted = {
        ...server.store.snapshot(),
        activity: examples.map(([at], index) => ({
          id: index + 1,
          at,
          action: "create" as const,
          targetKind: "task" as const,
          targetId: task.id,
        })),
      };
      const { renderDashboard } = await import("../src/dashboard.ts");
      const page = renderDashboard(planted as Snapshot, now);
      for (const [at, label] of examples) {
        const occurrences = page.html.split(`<time datetime="${at}">`).length - 1;
        assert.equal(occurrences, 1, `${at} renders exactly once`);
        assert.ok(
          page.html.includes(`<time datetime="${at}">${label}</time>`),
          `${at} reads ${label}`,
        );
      }
      assert.equal(readHome(page.html).activityRows[0]!.fields.find((one) => one.name === "action")!.text, "Created");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Kanban: the same facts, one card per task
// ---------------------------------------------------------------------------

describe("kanban cards: the same task facts in compact column rows", () => {
  it("shows a task once in In progress on every board it belongs to, with the same facts as Home", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(server.store);
      const paths = [
        "/kanban",
        `/clients/${seeded.clientId}/kanban`,
        `/engagements/${seeded.engagementId}/kanban`,
        `/projects/${seeded.projectId}/kanban`,
      ];
      for (const path of paths) {
        const board = await send(server.origin, { path });
        assert.equal(board.status, 200, path);
        const seen = readKanban(board.body);
        assert.deepEqual(
          seen.lanes.map((lane) => lane.name),
          ["Open", "In progress", "Waiting"],
          `${path} keeps its counted active lanes in order`,
        );
        // The task is shown once, in In progress only.
        assert.deepEqual(
          laneTaskIds(seen, "In progress").filter((id) => id === seeded.reviewId),
          [seeded.reviewId],
          `${path} shows it once in In progress`,
        );
        assert.ok(!laneTaskIds(seen, "Open").includes(seeded.reviewId), `${path} keeps it out of Open`);
        assert.ok(!laneTaskIds(seen, "Done").includes(seeded.reviewId), `${path} keeps it out of Done`);
        const card = cardOfId(seen, seeded.reviewId);
        assert.ok(card !== undefined, `${path} shows the task's own card`);
        // The closed face carries the decisions only: the escaped title, the
        // plain priority, the stored owner and the readable dated `time` with
        // its attention badge. Status is the lane heading, never repeated.
        assert.equal(card.title, "Review <A>");
        assert.equal(card.href, `/tasks/${seeded.reviewId}`);
        // The face's title and the client name beside it are each their own
        // link, on the closed card the reader meets first.
        assert.equal(card.client, "Northwind & Sons", `${path} names the client on the closed face`);
        assert.equal(card.clientHref, `/clients/${seeded.clientId}`, `${path} links that name to the client record`);
        assert.deepEqual(card.faceHrefs, [`/tasks/${seeded.reviewId}`, `/clients/${seeded.clientId}`],
          `${path} keeps both face links separate`);
        assert.equal(card.priority, "High");
        assert.equal(card.owner, "on_hold & Co");
        assert.equal(card.date, "Tue 29 Feb 2028 Overdue");
        assert.equal(card.day, "2028-02-29");
        assert.equal(card.attention, "Overdue");
        assert.ok(card.outer.includes(escapeHtml("Review <A>")), "the title is escaped");
        assert.ok(!card.outer.includes("<A>"));
        assert.doesNotMatch(card.outer, /badge-info/);
        // The ancestry is the same set of links as on Home, inside Task options.
        assert.equal(card.options?.summary, "Task options");
        assert.equal(card.options?.open, false);
        assert.equal(card.facts.get("client"), "Northwind & Sons");
        assert.equal(card.facts.get("engagement"), "Retainer");
        assert.equal(card.facts.get("project"), "Rollout");
        assert.ok(card.outer.includes(`href="/clients/${seeded.clientId}"`));
        assert.ok(card.outer.includes(`href="/engagements/${seeded.engagementId}"`));
        assert.ok(card.outer.includes(`href="/projects/${seeded.projectId}"`));
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the actionable and completed context, empty sentences, scope membership and the placeholders", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      const board = await send(server.origin, { path: "/kanban" });
      assert.equal(board.status, 200);
      const text = board.body;
      assert.ok(text.includes("Open"), "open is actionable");
      assert.ok(text.includes("In progress"), "in progress is actionable");
      assert.ok(text.includes("Waiting"), "waiting is its own state");
      assert.ok(text.includes("Done"), "done is completed");
      // Each lane is one counted heading; a populated lane adds its cards.
      const seen = readKanban(text);
      assert.deepEqual(
        seen.lanes.map((lane) => [lane.name, lane.count]),
        [["Open", 0], ["In progress", 1], ["Waiting", 1]],
      );
      assert.deepEqual(laneTaskIds(seen, "Open"), [], "the open lane is empty");
      assert.ok(!text.includes('class="card-list"'), "no lane keeps the panel list");
      // No lane repeats a subtitle or an empty-state sentence.
      assert.doesNotMatch(text, /column-context|empty-state|No actionable tasks|No completed tasks|No waiting tasks/);
      // The scope's own membership: a client board holds the client's work.
      const clientBoard = await send(server.origin, { path: `/clients/${seeded.clientId}/kanban` });
      assert.equal(clientBoard.status, 200);
      assert.deepEqual(laneTaskIds(readKanban(clientBoard.body), "Waiting"), laneTaskIds(seen, "Waiting"));
      const projectBoard = await send(server.origin, { path: `/projects/${seeded.projectId}/kanban` });
      assert.deepEqual(laneTaskIds(readKanban(projectBoard.body), "Waiting"), laneTaskIds(seen, "Waiting"));
      // A blank owner and an absent project are omitted from the face and named
      // as unset inside Task options.
      const dueSoon = laneNamed(seen, "In progress")!.cards[0];
      assert.equal(dueSoon.owner, "");
      assert.equal(dueSoon.facts.get("owner"), "(none)");
      assert.equal(dueSoon.facts.get("project"), "(no project)");
    } finally {
      await server.close();
    }
  });

  it("renders a board from a direct two-argument call and reads the local day once", async () => {
    const server = await running({ now: fixedClock() });
    try {
      await seedBoard(server.store);
      const snapshot = server.store.snapshot();
      // A direct caller keeps working: two arguments, no clock.
      const direct = renderBoard(snapshot, { kind: "all" });
      assert.ok(direct.html.includes("Waiting"));
      assert.ok(direct.html.includes('<time datetime="2028-02-29">Tue 29 Feb 2028</time>'));
      // One populated board render reads the system clock exactly once.
      let reads = 0;
      const server2 = await running({ now: fixedClock(), onRead: () => (reads += 1) });
      try {
        await seedBoard(server2.store);
        reads = 0;
        const page = await send(server2.origin, { path: "/kanban" });
        assert.equal(page.status, 200);
        assert.equal(reads, 1, "one rendered board reads the reference day once");
      } finally {
        await server2.close();
      }
    } finally {
      await server.close();
    }
  });

  it("keeps each badge's own tone on a board with a waiting overdue task, a due-soon task and a done task", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      // A waiting task dated inside the seven-day window: its lane says Waiting
      // in amber while its own deadline reads blue, so the two facts are told
      // apart on one card.
      const waitingSoon = await server.store.createTask({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Waiting soon",
        status: "waiting",
        priority: "normal",
        owner: "Sam",
        dueDate: "2028-03-05",
      });
      const document = (await send(server.origin, { path: "/kanban" })).body;
      const seen = readKanban(document);

      // The waiting overdue card: the lane says Waiting in words and amber, and
      // the face keeps only the task's own deadline badge, which is dangerous.
      const overdue = cardOfId(seen, seeded.waitingOverdueId)!;
      assert.equal(laneOfTask(seen, seeded.waitingOverdueId), "waiting");
      assert.equal(overdue.day, "2028-02-29");
      assert.equal(overdue.date, "Tue 29 Feb 2028 Overdue");
      assert.deepEqual({ label: overdue.attention, tone: overdue.attentionTone }, { label: "Overdue", tone: "danger" });
      assert.deepEqual(overdue.faceBadges, [{ label: "Overdue", tone: "danger" }], "the face carries its deadline badge alone");
      assert.deepEqual(overdue.disclosedDue, { label: "Overdue", tone: "danger" },
        "the Task options Due date fact carries the same badge");

      const soon = cardOfId(seen, seeded.dueSoonId)!;
      assert.equal(laneOfTask(seen, seeded.dueSoonId), "in_progress");
      assert.equal(soon.date, "Sun 5 Mar 2028 Due soon");
      assert.deepEqual({ label: soon.attention, tone: soon.attentionTone }, { label: "Due soon", tone: "info" },
        "a due-soon deadline takes the information tone");
      assert.deepEqual(soon.faceBadges, [{ label: "Due soon", tone: "info" }]);
      assert.deepEqual(soon.disclosedDue, { label: "Due soon", tone: "info" });

      // The waiting due-soon card: the workflow state is the lane heading and
      // keeps its amber ink, while the card's only badge is the blue deadline.
      const waitingCard = cardOfId(seen, waitingSoon.id)!;
      assert.equal(laneOfTask(seen, waitingSoon.id), "waiting");
      assert.equal(waitingCard.title, "Waiting soon");
      assert.equal(waitingCard.date, "Sun 5 Mar 2028 Due soon");
      assert.deepEqual(waitingCard.faceBadges, [{ label: "Due soon", tone: "info" }],
        "no redundant Waiting chip on the face");
      assert.deepEqual(waitingCard.disclosedDue, { label: "Due soon", tone: "info" });

      // The done task stays out of the three active lanes and is revealed by
      // the switch under its period, where it keeps its own Done badge.
      assert.equal(cardOfId(seen, seeded.doneId), undefined, "a done task stays out of the active lanes");
      const revealed = readKanban(
        (await send(server.origin, { path: "/kanban", cookie: "devmesh_show_done=1" })).body,
      );
      const done = cardOfId(revealed, seeded.doneId)!;
      assert.ok(done !== undefined, "Show done reveals the done task");
      assert.equal(done.day, "2028-02-29");
      assert.equal(done.date, "Due Tue 29 Feb 2028");
      assert.equal(done.attention, "", "a done task earns no attention badge");
      assert.deepEqual(done.faceBadges, [], "a done task earns no attention badge on its face");
      assert.equal(done.status.label, "Done", "the revealed done card states Done");
      assert.equal(done.status.tone, "success", "the Done badge carries its tone");
      assert.deepEqual(done.disclosedDue, { label: "", tone: "" }, "nor does its Due date fact");

      // The lane inks stay the workflow tones in both themes, so the Waiting
      // heading is amber however its cards' deadlines are coloured. The board is
      // measured live in Chromium, inside its own board group.
      await onRoute(server.origin, "/kanban", 1366, "light", async (view) => {
        const tokens = await boardTokens(view);
        const waiting = await laneHeadingOf(view, "waiting");
        const progress = await laneHeadingOf(view, "in_progress");
        assert.ok(sameComputedColor(waiting.dotInk, tokens.warning), "the Waiting dot keeps its amber ink");
        assert.ok(sameComputedColor(progress.dotInk, tokens.info), "the In progress dot keeps its blue ink");
        assert.ok(!sameComputedColor(waiting.dotInk, progress.dotInk), "Waiting and In progress lanes are told apart");
      });

      // The board reflows from three lanes to two and then one, and the opened
      // Task options keeps its facts and its form inside the card at each width.
      for (const [width, tracks] of [[1366, 3], [1000, 2], [560, 1]] as const) {
        await onRoute(server.origin, "/kanban", width, "light", async (view) => {
          assert.equal((await boardTracksIn(view, `${width}px board`)).length, tracks,
            `${tracks} lane${tracks === 1 ? "" : "s"} side by side at ${width} px`);
          const layout = await cardLayoutOf(view, "waiting", seeded.waitingOverdueId);
          assert.equal(layout.cardKeepsHeight, true, `${width}px: the card keeps its closed height`);
          assert.equal(layout.laneKeepsHeight, true, `${width}px: the lane keeps its closed height`);
          assert.equal(layout.oneSelectAndSubmit, true, `${width}px: the move selector and submit are shown`);
          assert.deepEqual(layout.factLabels, ["Client", "Engagement", "Project", "Owner", "Due date"],
            `${width}px: every fact row is labelled`);
          assert.equal(layout.factValues.length, 5, `${width}px: every fact row prints a value`);
        });
      }
    } finally {
      await server.close();
    }
  });

  it("gives every move form its own named title and select, four ordered options and its own assertions", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      // Two identically titled tasks on one board, plus HTML-sensitive data.
      const twinA = await server.store.createTask({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Same <title>",
        status: "open",
        owner: "A & B",
      });
      const twinB = await server.store.createTask({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Same <title>",
        status: "open",
        owner: "C",
      });
      const document = (await send(server.origin, { path: `/projects/${seeded.projectId}/kanban` })).body;
      const allWork = readKanban((await send(server.origin, { path: "/kanban" })).body);
      const openLane = laneNamed(allWork, "Open")!;
      assert.ok(openLane.cards.length >= 2, "both identical titles are on the open column");
      assert.equal(new Set(openLane.cards.map((card) => card.id)).size, openLane.cards.length, "each card names its own task");
      for (const card of openLane.cards) {
        // The form's accessible name resolves through `aria-labelledby` to this
        // card's own title element: the target exists inside this card exactly
        // once, and another card's title can never be the target.
        assert.ok(card.options?.summary === "Task options");
        assert.equal(card.options?.open, false);
        assert.equal(card.outer.split('data-disclosure="options"').length - 1, 1, "one Task options per card");
        assert.equal(card.outer.split('data-field="title"').length - 1, 1, "one title element per card");
        const titleId = card.titleId;
        assert.ok(titleId !== undefined && titleId !== "", "the card's title element has its own id");
        assert.doesNotMatch(titleId, /\s/, "an id never carries whitespace");
        assert.equal(card.outer.split(`id="${titleId}"`).length - 1, 1, "no second element repeats the title id");
        const page$ = allWork.page;
        assert.equal(page$.byId(titleId)?.outer.includes('data-field="title"'), true, "the labelled target is a title element");
        assert.equal(page$.withAttr("data-field").filter((one) => attrOf(one, "id") === titleId).length, 1, "the title id names one element on the page");
        const move = card.move!;
        assert.equal(move.labelledby, titleId, "the form names its own card's title");
        assert.ok(card.outer.includes(`aria-labelledby="${titleId}"`), "the form's own card carries the reference");
        // Exactly the four options, in board order, raw values and human labels.
        assert.deepEqual(
          move.options.map((option) => `${option.value}=${option.label}`),
          ["open=Open", "in_progress=In progress", "waiting=Waiting", "done=Done"],
        );
        assert.equal(move.selected, "open", "exactly the current status is selected");
        assert.equal(move.submit, "Move");
        assert.equal(move.label, "Move to");
        assert.ok(!card.outer.includes('class="action-primary"'), "the move button is outlined, not filled");
        // The action and hidden fields are the task's own.
        const submitted = submittedValues(move);
        assert.equal(submitted["scopeKind"], "all");
        assert.equal(submitted["scopeId"], "");
        assert.ok([twinA.id, twinB.id].includes(submitted["id"]!), "each form asserts its own task");
        assert.equal(submitted["clientId"], seeded.clientId);
      }
      // The project board's form posts to its own task and carries that scope.
      const projectCards = readKanban(document);
      const projectCard = laneNamed(projectCards, "Waiting")!.cards[0];
      const projectMove = projectCard.move!;
      assert.equal(projectMove.hidden.get("scopeKind"), "project");
      assert.equal(projectMove.hidden.get("scopeId"), seeded.projectId);
      assert.equal(projectMove.action, `/tasks/${projectCard.id}/move`);
      void twinA;
      void twinB;
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Kanban: movement, correction and refusals
// ---------------------------------------------------------------------------

describe("kanban moves: the emitted form moves, refuses and corrects", () => {
  it("submits waiting from the project board, redirects there and moves the task once", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      const board = await send(server.origin, { path: `/projects/${seeded.projectId}/kanban` });
      const card = laneNamed(readKanban(board.body), "Waiting")!.cards[0];
      const move = card.move!;
      const form = { action: move.action, controls: new Map(Object.entries(submittedValues(move))) };
      assert.equal(form.controls.get("status"), "waiting");
      form.controls.set("status", "done");
      const reply = await send(server.origin, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
      assert.equal(reply.status, 303);
      assert.equal(reply.headers["location"], `/projects/${seeded.projectId}/kanban`);
      const after = await send(server.origin, {
        path: `/projects/${seeded.projectId}/kanban`,
        cookie: "devmesh_show_done=1",
      });
      const afterBoard = readKanban(after.body);
      assert.deepEqual(laneTaskIds(afterBoard, "Done"), []);
      assert.deepEqual(
        afterBoard.historyPeriods.flatMap((period) => period.cards.map((card) => card.id)),
        [seeded.taskId],
        "the moved task is revealed as finished while the switch is on",
      );
      assert.deepEqual(laneTaskIds(afterBoard, "Waiting"), []);
      const journal = server.store.snapshot().activity ?? [];
      const event = journal[journal.length - 1];
      assert.deepEqual(
        { action: event.action, targetKind: event.targetKind, targetId: event.targetId },
        { action: "edit", targetKind: "task", targetId: seeded.taskId },
      );
    } finally {
      await server.close();
    }
  });

  it("refuses paused with the shared correction page and keeps every submitted assertion, then repeats without them", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      const board = await send(server.origin, { path: "/kanban" });
      const waitingCard = laneNamed(readKanban(board.body), "Waiting")!.cards[0];
      const move = waitingCard.move!;
      const form = { action: move.action, controls: new Map(Object.entries(submittedValues(move))) };
      const before = JSON.stringify(server.store.snapshot());
      form.controls.set("status", "paused");
      const reply = await send(server.origin, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
      assert.equal(reply.status, 400);
      assert.match(String(reply.headers["content-type"]), /^text\/html/);
      assert.match(reply.body, /role="alert"[\s\S]*Choose a valid status/);
      assert.match(
        reply.body,
        /<select id="field-status"[^>]*aria-invalid="true" aria-describedby="field-status-error"[^>]*>[\s\S]*?<option value="paused" selected>paused \(not a valid choice\)<\/option>/,
      );
      assert.match(reply.body, /<div role="alert">[\s\S]*Choose a valid status/);
      assert.ok(reply.body.includes('<label for="field-status">Status</label>'), "the field label is Status");
      // The original action, scope and assertions survive the correction.
      assert.ok(reply.body.includes(`action="${form.action}"`));
      for (const name of ["scopeKind", "scopeId", "id", "clientId", "engagementId", "projectId"]) {
        assert.ok(
          reply.body.includes(`<input type="hidden" name="${name}" value="${escapeHtml(form.controls.get(name) ?? "")}">`),
          `${name} is resubmitted`,
        );
      }
      // The correction page is the shared correction page: its bottom control
      // is the one filled submit, worded Move.
      assert.match(reply.body, /<button class="action-secondary" type="submit">Move<\/button>\s*<\/form>/);
      assert.equal(JSON.stringify(server.store.snapshot()), before, "a refusal writes nothing");

      // Omitting every optional assertion keeps them omitted.
      const minimal = {
        status: "paused",
        scopeKind: form.controls.get("scopeKind")!,
        scopeId: form.controls.get("scopeId")!,
      };
      const omitted = await send(server.origin, { method: "POST", path: form.action, form: minimal });
      assert.equal(omitted.status, 400);
      for (const name of ["clientId", "engagementId", "projectId"]) {
        assert.ok(!omitted.body.includes(`name="${name}"`), `${name} stays omitted`);
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before, "the second refusal writes nothing");
      // A conflicting identity is the existing plain 400, and a missing task is a 404.
      const conflict = await send(server.origin, {
        method: "POST",
        path: form.action,
        form: { ...Object.fromEntries(form.controls), id: "task-999", status: "paused" },
      });
      assert.equal(conflict.status, 400);
      assert.match(String(conflict.headers["content-type"]), /^text\/plain/);
      const missing = await send(server.origin, {
        method: "POST",
        path: "/tasks/task-999/move",
        form: { ...Object.fromEntries(form.controls), status: "paused" },
      });
      assert.equal(missing.status, 404);
      assert.equal(JSON.stringify(server.store.snapshot()), before, "no refusal writes");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Home as one composed page at the fixed Dec 4, 2026 reference day
// ---------------------------------------------------------------------------

/** A clock pinned at midday on a calendar day, so no time zone can move it. */
function clockAt(date: string): () => Date {
  return () => new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 12, 0, 0);
}

/** The fixed reference day the composition cases read. */
const COMPOSED_TODAY = "2026-12-04";

/** The fixed reference day the cross-route status cases read. */
const STATUS_TODAY = "2026-12-05";

/**
 * One workspace for the cross-route status cases: Northwind Advisory active with
 * its planned Q1 growth plan engagement, and a task due 2 December that is Open
 * beside another that is In progress.
 */
async function seedStatusRoutes(store: Store): Promise<{
  readonly clientId: string;
  readonly engagementId: string;
  readonly openTaskId: string;
  readonly progressTaskId: string;
}> {
  const client = await store.createClient({ name: "Northwind Advisory" });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Q1 growth plan",
    status: "planned",
  });
  const openTask = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Draft the quarterly plan",
    status: "open",
    priority: "normal",
    owner: "Ada",
    dueDate: "2026-12-02",
  });
  const progressTask = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Collect last year's figures",
    status: "in_progress",
    priority: "normal",
    owner: "Bo",
  });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    openTaskId: openTask.id,
    progressTaskId: progressTask.id,
  };
}

/**
 * One detail page's labelled fact as the same badge shows it: the visible word
 * and the tone that word carries, read from the one element carrying both.
 */
function detailBadge(body: string, label: string): { readonly word: string; readonly tone: string } {
  const fact = readRecord(body).fact(label);
  const badge = new Page(fact.value).withAttr("data-tone")[0];
  return { word: visibleText(badge), tone: attrOf(badge, "data-tone") };
}

/** The attention area: Home's main content before the secondary panel. */
/**
 * Every row of the Home page — in either the agenda or an activity list, the
 * disclosed ones included — whose own title links that record. A record shown
 * once in the agenda and once in the journal reads as two rows here, so a test
 * counts a record's appearances without pinning a document-wide href string.
 */
function titleRows(home: ReturnType<typeof readHome>, href: string) {
  return [...home.agendaRows, ...home.activityRows, ...home.earlierActivityRows].filter(
    (row) => homeField(row, "title").href === href,
  );
}

interface ComposedFixture {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly renewId: string;
  readonly replyId: string;
  readonly accessId: string;
}

/**
 * The fixed local Dec 4, 2026 fixture: Renew is an open high-priority task due
 * yesterday (overdue), Reply is a waiting task due inside the window, and Access
 * is an open blocker with no date.
 */
async function seedComposed(store: Store): Promise<ComposedFixture> {
  const client = await store.createClient({ name: "Northwind & Sons" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Retainer <2026>" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Rollout" });
  const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
  const renew = await store.createTask({
    ...base, title: "Renew", status: "open", priority: "high", owner: "Ada", dueDate: "2026-12-03",
  });
  const reply = await store.createTask({
    ...base, title: "Reply", status: "waiting", priority: "normal", owner: "Bo", dueDate: "2026-12-09",
  });
  const access = await store.createItem({
    ...base, kind: "blocker", title: "Access", state: "open",
  });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    renewId: renew.id,
    replyId: reply.id,
    accessId: access.id,
  };
}

describe("home composition: one row per qualifying record in its first attention group", () => {
  it("shows Renew, Reply and Access exactly once each under their own group", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const ids = await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      // The tiles carry the counts, each from the whole selection, and the
      // navigation keeps its live Due destination.
      assert.deepEqual(homeCounts(home), [1, 1, 1], "the counts come from the whole selection");
      // The live Due destination stays in the navigation, outside main.
      assert.ok(
        home.page.elements.some(
          (one) => one.tag === "a" && one.href === "/due" && visibleText(one).includes("Due"),
        ),
        "the live Due destination stays in the navigation",
      );
      assert.equal(home.agendaRows.filter((one) => one.id === ids.renewId).length, 1, "Renew once");
      assert.equal(home.agendaRows.filter((one) => one.id === ids.replyId).length, 1, "Reply once");
      assert.equal(home.agendaRows.filter((one) => one.id === ids.accessId).length, 1, "Access once");
      assert.deepEqual(homeIdsOf(home, "Overdue tasks"), [ids.renewId]);
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [ids.replyId]);
      assert.deepEqual(homeIdsOf(home, "Open blockers"), [ids.accessId]);

      // Renew reads its priority word and its late date; Reply its waiting
      // status and its own calendar date; Access its plain kind and state.
      const renew = homeRowsOf(home, "Overdue tasks")[0];
      assert.equal(homeText(renew, "priority"), "High priority");
      assert.equal(homeDay(renew), "2026-12-03", "the row prints the stored day");
      assert.equal(homeText(renew, "date"), "3 Dec");
      const reply = homeRowsOf(home, "Tasks due soon")[0];
      assert.equal(homeText(reply, "status"), "Waiting", "the row shows the stored status");
      assert.equal(homeTone(reply, "status"), "warning", "a waiting task carries the warning tone");
      const access = homeRowsOf(home, "Open blockers")[0];
      assert.equal(homeText(access, "priority"), "Blocker", "the kind is plain text");
      assert.equal(homeText(access, "status"), "Open");

      // The Open blockers heading and the blocker it leads state one workflow
      // state: the group's visible band name, the neutral tone its heading
      // indicator carries, and Access's own Open chip with that same tone,
      // read from the group's heading alone so no row's chip answers for it.
      const blockers = homeGroupOf(home, "Open blockers");
      assert.notEqual(blockers, undefined, "the Open blockers group is drawn");
      assert.equal(blockers!.heading, "Open blockers", "the group's band names Open blockers");
      assert.equal(blockers!.indicatorTone, "neutral", "the heading indicator carries the neutral Open tone");
      assert.equal(homeTone(access, "status"), "neutral", "Access's Open chip carries the neutral tone");
      assert.equal(
        blockers!.indicatorTone,
        homeTone(access, "status"),
        "the heading's mark and its record's chip agree on the one Open state",
      );
      // Only the blockers heading carries that mark; every other group keeps
      // its plain dot.
      assert.equal(homeIndicatorTone(home, "Overdue tasks"), "", "the overdue heading keeps its plain dot");
      assert.equal(homeIndicatorTone(home, "Tasks due soon"), "", "the due-soon heading keeps its plain dot");

      // The heading's mark is painted in the same ink the Open chip prints in,
      // in both themes, so a person meets one neutral Open treatment twice:
      // once on the band and once on the record. Both are measured in Chromium:
      // the mark is the blockers group's own h2 incident, the chip is Access's
      // own status field, and the two are compared as the browser serializes them.
      for (const theme of ["light", "dark"] as const) {
        await onRoute(server.origin, "/", 1366, theme, async (view) => {
          const group = view.locator("main [data-group-id=blockers]");
          assert.equal(await group.count(), 1, `${theme}: the Open blockers group is drawn once`);
          const mark = group.locator("h2 i[data-tone=neutral]");
          const chip = group.locator(`[data-record-id="${ids.accessId}"] [data-field=status][data-tone=neutral]`);
          assert.equal(await mark.count(), 1, `${theme}: the blockers h2 draws one neutral heading mark`);
          assert.equal(await chip.count(), 1, `${theme}: Access shows one neutral Open chip in its status field`);
          assert.equal(await mark.isVisible(), true, `${theme}: the heading mark is visible`);
          assert.equal(await chip.isVisible(), true, `${theme}: Access's Open chip is visible`);
          const markInk = (await restingStyle(view, mark, ["background-color"]))["background-color"] ?? "";
          const chipInk = (await restingStyle(view, chip, ["color"]))["color"] ?? "";
          assert.ok(
            sameComputedColor(markInk, chipInk),
            `${theme}: the heading mark wears Access's own Open chip ink, got ${markInk} and ${chipInk}`,
          );
        });
      }

      // The rows keep their ancestry and the tasks their owner and due date.
      assert.ok(renew.links.some((one) => one.href === `/projects/${ids.projectId}` && one.text === "Rollout"));
      assert.ok(renew.links.some((one) => one.href === `/clients/${ids.clientId}` && one.text === "Northwind & Sons"));
      assert.ok(renew.links.some((one) => one.href === `/engagements/${ids.engagementId}` && one.text === "Retainer <2026>"));
      assert.ok(homeText(renew, "owner").includes("Ada"), "the stored owner is shown");
      assert.equal(homeDay(reply), "2026-12-09");
      assert.equal(homeText(renew, "status"), "Open");

      // The duplicate groups are absent because their records already lead.
      assert.ok(!home.groupOrder.includes("high-priority"), "no duplicate high-priority group");
      assert.ok(!home.groupOrder.includes("waiting"), "no duplicate waiting group");
    } finally {
      await server.close();
    }
  });

  it("marks every ancestry anchor as a link at rest, in every state and at every width", async () => {
    // D1 and D2: the agenda's slash-divided path is a set of links the person
    // can follow from the client down to the project, so each name wears the
    // same resting underline as the client and engagement names in Recent
    // activity and on /due, and each one is its own destination.
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const ids = await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      const expected: readonly (readonly [string, string])[] = [
        ["Northwind & Sons", `/clients/${ids.clientId}`],
        ["Retainer <2026>", `/engagements/${ids.engagementId}`],
        ["Rollout", `/projects/${ids.projectId}`],
      ];
      const rows: readonly [string, string][] = [
        ["Overdue tasks", ids.renewId],
        ["Tasks due soon", ids.replyId],
        ["Open blockers", ids.accessId],
      ];
      for (const [group, recordId] of rows) {
        const row = homeRowsOf(home, group).find((one) => one.id === recordId);
        assert.notEqual(row, undefined, `${group} shows its own record`);
        assert.equal(homeText(row!, "ancestry"), expected.map(([name]) => name).join(""),
          `${group}: the path names the client, engagement and project in order`);
        assert.equal(row!.links.filter((one) => one.text === "/").length, 0,
          `${group}: the separating slashes are never links`);
        const ancestryLinks = row!.links.filter((one) => one.text !== homeText(row!, "title"));
        assert.deepEqual(
          ancestryLinks.map((one) => [one.text, one.href]),
          expected.map(([name, href]) => [name, href]),
          `${group}: each name travels to its own detail destination`,
        );
      }
      // The Recent activity rows show the same ancestry links, underlined at
      // rest like the agenda's path, so the two surfaces read alike.
      const activity = home.activityRows.find((one) => homeField(one, "title").href === `/tasks/${ids.renewId}`);
      assert.notEqual(activity, undefined, "Renew's own event is listed");
      assert.deepEqual(
        activity!.links.slice(1).map((one) => [one.text, one.href]),
        [expected[0], expected[1]].map(([name, href]) => [name, href]),
        "the event's context names the client and engagement",
      );

      for (const width of [1366, 390] as const) {
        for (const theme of ["light", "dark"] as const) {
          await onRoute(server.origin, "/", width, theme, async (view) => {
            const at = `${width}px ${theme}`;
            const tokens = await computedTokens(view, ["--accent"]);
            const accent = tokens.colors["--accent"] ?? "";
            assert.notEqual(accent, "", `${at}: the accent token resolves`);
            for (const [group, recordId] of rows) {
              const row = view.locator(`main [data-group-id="${homeGroupId(group)}"] [data-record-id="${recordId}"]`);
              assert.equal(await row.count(), 1, `${at}: ${group} draws its record once`);
              const ancestry = row.locator('[data-field="ancestry"]');
              const anchors = ancestry.locator("a");
              assert.equal(await anchors.count(), 3, `${at}: the path carries three links`);
              for (let index = 0; index < 3; index += 1) {
                const anchor = anchors.nth(index);
                assert.equal(await anchor.isVisible(), true, `${at}: the ${index + 1}th name is visible`);
                assert.equal(await anchor.innerText(), expected[index]![0], `${at}: the name reads its own label`);
                const rest = await restingStyle(view, anchor, ["text-decoration-line"]);
                assert.equal(rest["text-decoration-line"] ?? "", "underline",
                  `${at}: the ${index + 1}th name is underlined at rest`);
                const hovered = await hoverStyle(view, anchor, ["text-decoration-line", "color"]);
                assert.equal(hovered["text-decoration-line"] ?? "", "underline",
                  `${at}: the ${index + 1}th name keeps its underline on hover`);
                assert.ok(sameComputedColor(hovered["color"] ?? "", accent),
                  `${at}: hovering the ${index + 1}th name paints the accent, got ${hovered["color"]}`);
                const focused = await focusedStyle(view, anchor, ["text-decoration-line", "outline-style"],
                  `${at} ${group} ancestry ${index + 1}`);
                assert.equal(focused["text-decoration-line"] ?? "", "underline",
                  `${at}: the focused ${index + 1}th name keeps its underline`);
                assert.equal(focused["outline-style"] ?? "", "solid",
                  `${at}: the ${index + 1}th name draws its own focus outline`);
              }
              // The slashes between the names are decorative, never links.
              for (const separator of await ancestry.locator("span[aria-hidden]").all()) {
                assert.equal(await separator.locator("a").count(), 0, `${at}: a separator is never a link`);
                assert.equal(await separator.innerText(), "/", `${at}: the separator prints a slash`);
              }
            }
            // The Recent activity context names are underlined at rest too, so
            // the agenda's path wears the same navigation cue.
            const feed = view.locator(
              `main [data-panel="activity"] li[data-row]:has([data-field="title"] a[href="/tasks/${ids.renewId}"]) [data-field="ancestry"] a`,
            );
            assert.equal(await feed.count(), 2, `${at}: the event names its two context links`);
            for (let index = 0; index < 2; index += 1) {
              const rest = await restingStyle(view, feed.nth(index), ["text-decoration-line"]);
              assert.equal(rest["text-decoration-line"] ?? "", "underline",
                `${at}: the activity context link ${index + 1} is underlined at rest`);
            }
          });
        }
      }

      // The matching task's Client and Engagement fields on /due carry the same
      // resting underline, as the plan's cross-surface comparison asks.
      await onRoute(server.origin, "/due", 1366, "light", async (view) => {
        const dueRow = view.locator(`main [data-record-id="${ids.renewId}"]`).first();
        assert.equal(await dueRow.count(), 1, "the due list shows the overdue task once");
        for (const [label, name] of [["Client", "Northwind & Sons"], ["Engagement", "Retainer <2026>"]] as const) {
          const link = dueRow.locator(`[data-field-label="${label}"] a`).first();
          assert.equal(await link.innerText(), name, `/due names the ${label} link`);
          const rest = await restingStyle(view, link, ["text-decoration-line"]);
          assert.equal(rest["text-decoration-line"] ?? "", "underline", `/due ${label} link is underlined at rest`);
        }
      });

      // At 1366 px in the light theme, follow Renew's three names in order,
      // returning Home between visits, and confirm the resting cue survives.
      await onRoute(server.origin, "/", 1366, "light", async (view) => {
        const names = ["Northwind & Sons", "Retainer <2026>", "Rollout"];
        const wanted = [`/clients/${ids.clientId}`, `/engagements/${ids.engagementId}`, `/projects/${ids.projectId}`];
        for (let index = 0; index < 3; index += 1) {
          const anchor = view
            .locator(`main [data-group-id="overdue"] [data-record-id="${ids.renewId}"] [data-field="ancestry"]`)
            .locator("a")
            .nth(index);
          assert.equal(await anchor.innerText(), names[index]);
          await Promise.all([view.waitForURL(`**${wanted[index]}`), anchor.click()]);
          assert.equal(view.url().endsWith(wanted[index]!), true, `following ${names[index]} opens its detail`);
          await view.goto(`${server.origin}/`);
          const returned = view
            .locator(`main [data-group-id="overdue"] [data-record-id="${ids.renewId}"] [data-field="ancestry"]`)
            .locator("a")
            .nth(index);
          const rest = await restingStyle(view, returned, ["text-decoration-line"]);
          assert.equal(rest["text-decoration-line"] ?? "", "underline",
            `after returning, ${names[index]} is still underlined at rest`);
        }
      });
    } finally {
      await server.close();
    }
  });

  it("keeps the longer hierarchy path readable and contained at 390 px with JavaScript disabled", async () => {
    // D2: the sample's own longer hierarchy names, shown as a Due soon task and
    // an Open blockers work item, must wrap inside the agenda on a phone, stay
    // three separate links, and never push the document wider than the viewport.
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({
        clientId: client.id, name: "Spring Planning Review",
      });
      const project = await server.store.createProject(
        { engagementId: engagement.id, name: "Website Refresh" },
      );
      const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
      const reply = await server.store.createTask({
        ...base, title: "Wait for the signed scope", status: "waiting", priority: "normal",
        owner: "Bo", dueDate: "2026-12-09",
      });
      const access = await server.store.createItem({
        ...base, kind: "blocker", title: "Wait for the signed scope", state: "open",
      });
      const names = ["Northwind Advisory", "Spring Planning Review", "Website Refresh"];
      const rows: readonly [string, string][] = [
        ["due-soon", reply.id],
        ["blockers", access.id],
      ];
      const browser = await launchChromium();
      try {
        for (const theme of ["light", "dark"] as const) {
          const context = await browser.newContext({
            viewport: { width: 390, height: 900 },
            colorScheme: theme,
            javaScriptEnabled: false,
          });
          try {
            const page = await context.newPage();
            await page.goto(`${server.origin}/`, { waitUntil: "load" });
            const at = `390px ${theme}`;
            const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth);
            const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
            assert.ok(scrollWidth <= viewportWidth,
              `${at}: the document fits the viewport horizontally, got ${scrollWidth} > ${viewportWidth}`);
            const agenda = await renderedBox(page.locator("main section.agenda"), `${at} agenda`);
            for (const [group, recordId] of rows) {
              const row = page.locator(`main [data-group-id="${group}"] [data-record-id="${recordId}"]`);
              assert.equal(await row.count(), 1, `${at}: ${group} draws its row once`);
              const anchors = row.locator('[data-field="ancestry"]').locator('a');
              assert.equal(await anchors.count(), 3, `${at}: ${group} keeps three separate links`);
              for (let index = 0; index < 3; index += 1) {
                const anchor = anchors.nth(index);
                assert.equal(await anchor.isVisible(), true, `${at}: ${group} link ${index + 1} is visible`);
                assert.equal(await anchor.innerText(), names[index], `${at}: ${group} link ${index + 1} reads its name`);
                const box = await renderedBox(anchor, `${at} ${group} link ${index + 1}`);
                assert.ok(box.left >= agenda.left - 1, `${at}: ${group} link ${index + 1} starts inside the agenda`);
                assert.ok(box.right <= agenda.right + 1, `${at}: ${group} link ${index + 1} ends inside the agenda`);
                assert.ok(box.width > 0 && box.height > 0, `${at}: ${group} link ${index + 1} paints`);
              }
              // The path wraps onto more than one line inside the agenda, and
              // the longest name stays complete and unclipped.
              const tops = new Set<number>();
              for (let index = 0; index < 3; index += 1) {
                const link = await renderedBox(anchors.nth(index), `${at} ${group} link ${index + 1}`);
                tops.add(Math.round(link.top));
                const clipped = await anchors.nth(index).evaluate(
                  (element) => element.scrollWidth > element.clientWidth + 1,
                );
                assert.equal(clipped, false, `${at}: ${group} link ${index + 1} is not clipped`);
              }
              assert.ok(tops.size > 1,
                `${at}: ${group} wraps its path onto more than one line, got tops ${[...tops].join(",")}`);
              const project = anchors.nth(2);
              assert.equal(await project.innerText(), "Website Refresh", `${at}: the project name is complete`);
              const projectBox = await renderedBox(project, `${at} ${group} project link`);
              assert.ok(projectBox.right <= agenda.right + 1 && projectBox.left >= agenda.left - 1,
                `${at}: the complete project name lies inside the agenda`);
            }
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  });

  it("reads the same facts when a renderer reorders an element's classes and attributes", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const ids = await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      // The hooks name the facts, so the presentation can be reworked without
      // breaking a reader: classes moved after `data-tone`, the icon's own
      // attributes reordered, and the row's marks in a different order.
      const reordered = document
        .replace(/<span class="([^"]*)" data-tone="([^"]*)"/g, '<span data-tone="$2" class="$1"')
        .replace(/<span data-tone="([^"]*)" class="([^"]*)"( data-field="[^"]*")/g, '<span$3 class="$2" data-tone="$1"')
        .replace(/<span class="event-icon ([^"]*)" aria-hidden="true"( data-field="[^"]*")( data-kind="[^"]*")( data-icon="[^"]*")/g,
          '<span$4$3$2 aria-hidden="true" class="event-icon $1"');
      assert.notEqual(reordered, document, "the copy really moved attributes");
      const home = readHome(reordered);
      const reply = homeRowsOf(home, "Tasks due soon")[0]!;
      assert.equal(homeText(reply, "status"), "Waiting", "the status is read by its hook, not its attribute order");
      assert.equal(homeTone(reply, "status"), "warning", "the tone is read by its own attribute");
      assert.deepEqual(homeIdsOf(home, "Overdue tasks"), [ids.renewId]);
      assert.deepEqual(homeCounts(home), [1, 1, 1]);
    } finally {
      await server.close();
    }
  });

  it("fails the row and count checks on copies whose displayed content or printed number changed", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const ids = await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      // The hooks stay in place; only what the person sees changes, so each
      // altered copy is exactly the case a hook-only reader must still catch.
      const withoutRowContent = document.replace(
        /(<li class="row" data-row data-record-id="task-[^"]*">)[\s\S]*?(<\/li>)/,
        "$1$2",
      );
      assert.notEqual(withoutRowContent, document);
      const stripped = homeRowsOf(readHome(withoutRowContent), "Overdue tasks")[0]!;
      assert.notEqual(stripped.id, undefined, "the row hook survives");
      assert.equal(homeText(stripped, "status"), "", "the stripped row shows no status, so a text check fails");
      assert.equal(homeText(stripped, "priority"), "", "and no priority");
      assert.deepEqual(stripped.links, [], "and no destinations");
      const changedCount = document.replace(/data-count="overdue">1</, 'data-count="overdue">2<');
      assert.notEqual(changedCount, document);
      assert.deepEqual(homeCounts(readHome(changedCount)), [2, 1, 1], "the printed number is what the tile check reads");
      void ids;
    } finally {
      await server.close();
    }
  });

  it("keeps the range endpoints as two semantic dates each, with their readable text", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      assert.deepEqual(homeRange(home, "Overdue tasks").days, ["2026-12-03", "2026-12-03"]);
      assert.equal(homeRange(home, "Overdue tasks").text, "3 Dec\u20133 Dec", "the overdue band names its own range compactly");
      assert.deepEqual(homeRange(home, "Tasks due soon").days, ["2026-12-04", "2026-12-11"]);
      assert.equal(homeRange(home, "Tasks due soon").text, "4 Dec 2026 \u2013 11 Dec 2026", "the due-soon band names its whole window in full dates");
    } finally {
      await server.close();
    }
  });

  it("gives an undated high-priority Renew its own row under High-priority tasks", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const ids = await seedComposed(server.store);
      const undated = await server.store.createTask({
        clientId: ids.clientId, engagementId: ids.engagementId, title: "Renew", status: "open", priority: "high",
      });
      assert.notEqual(undated.id, ids.renewId, "the two Renew records are distinct");
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      assert.deepEqual(homeIdsOf(home, "Overdue tasks"), [ids.renewId]);
      assert.deepEqual(homeIdsOf(home, "High-priority tasks"), [undated.id]);
      const row = homeRowsOf(home, "High-priority tasks")[0]!;
      assert.equal(homeText(row, "date"), "No due date", "an undated task says so");
      assert.equal(homeDay(row), "", "an undated task carries no time element");
    } finally {
      await server.close();
    }
  });

  it("drops a created task's row once its engagement is archived", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      // The Add task start leads to the real chooser and the scoped form: the
      // one anchor in main whose visible name is Add task, outside any row.
      const home = await send(server.origin, { path: "/" });
      const servedHome = readHome(home.body);
      const main = servedHome.page.byId("main");
      const addTasks = servedHome.page
        .links(main)
        .filter((one) => !servedHome.page.inside(one, "data-field") && visibleText(one).trim() === "Add task");
      assert.equal(addTasks.length, 1, "Home offers one Add task start");
      assert.equal(addTasks[0]!.href, "/new/task", "the start leads to the task chooser");
      const chooser = await send(server.origin, { path: addTasks[0]!.href! });
      assert.equal(chooser.status, 200);
      const chosen = `/engagements/${encodeURIComponent(engagement.id)}/tasks/new`;
      assert.ok(chooser.body.includes(`href="${escapeHtml(chosen)}"`), "the chooser names the scoped form");
      const created = await send(server.origin, {
        method: "POST",
        path: chosen,
        form: { title: "Filed return", status: "open", priority: "high", dueDate: "2026-12-03" },
      });
      assert.equal(created.status, 303, "the create redirects to the new record");
      const taskId = decodeURIComponent(String(created.headers.location)).split("/").pop()!;
      const after = await send(server.origin, { path: "/" });
      const afterHome = readHome(after.body);
      const afterRows = afterHome.agendaRows.filter((one) => one.id === taskId);
      assert.equal(afterRows.length, 1, "the new task is shown once");
      assert.deepEqual(
        afterRows[0]!.links.filter((one) => one.text === "Filed return").map((one) => one.href),
        [`/tasks/${taskId}`],
        "its title links its own detail",
      );
      assert.deepEqual(homeIdsOf(afterHome, "Overdue tasks"), [taskId], "the new task lands in Overdue");
      // Archiving its ancestor removes the descendant on the next GET /.
      await server.store.setArchived("engagement", engagement.id, true);
      const archived = await send(server.origin, { path: "/" });
      const archivedHome = readHome(archived.body);
      assert.deepEqual(
        archivedHome.agendaRows.filter((one) => one.id === taskId),
        [],
        "the descendant disappears from the agenda",
      );
      assert.equal(archived.body.split("Nothing needs attention.").length - 1, 1, "one sentence remains");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Home: the three summary tiles and the agenda they name
// ---------------------------------------------------------------------------

describe("home tiles: three counts at the request-local day, each naming its work", () => {
  it("counts Renew, Call and Review in order and lands each tile on its own group", async () => {
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Q1 plan" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const renew = await server.store.createTask({ ...base, title: "Renew", status: "open", priority: "normal", dueDate: "2026-12-02" });
      const call = await server.store.createTask({ ...base, title: "Call", status: "open", priority: "high", dueDate: "2026-12-05" });
      const review = await server.store.createTask({ ...base, title: "Review", status: "open", priority: "normal", dueDate: "2026-12-12" });
      const reply = await server.store.createTask({ ...base, title: "Reply", status: "waiting", priority: "normal" });
      const document = (await send(server.origin, { path: "/" })).body;

      const home = readHome(document);
      assert.deepEqual(home.cards.map((one) => one.card), ["overdue", "due", "waiting"], "Overdue, Due soon, Waiting, in order");
      assert.deepEqual(homeCounts(home), [1, 2, 1], "each tile counts its whole selection");
      assert.equal(homeCard(home, "overdue")!.label, "Overdue task");
      assert.equal(homeCard(home, "overdue")!.hint, "Renew", "the overdue tile names its first task");
      assert.match(homeCard(home, "due")!.hint, /1 due today/, "the due tile names its due-today subtotal");
      assert.equal(homeCard(home, "waiting")!.hint, "Reply", "the waiting tile names its first task");

      // Each tile's own destination resolves to the group that holds the work.
      assert.ok(cardLandsOn(home, homeCard(home, "overdue")!, renew.id), "Overdue lands on Renew");
      assert.ok(cardLandsOn(home, homeCard(home, "due")!, call.id), "Due soon lands on Call");
      assert.ok(cardLandsOn(home, homeCard(home, "due")!, review.id), "Due soon also holds Review");
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [call.id, review.id], "Due soon reads Call then Review");
      assert.ok(cardLandsOn(home, homeCard(home, "waiting")!, reply.id), "Waiting lands on Reply");
    } finally {
      await server.close();
    }
  });

  it("shows a Due soon tile and its band on Tuesday 22 December 2026, beside Time this week's own week", async () => {
    const server = await running({ now: clockAt("2026-12-22") });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Q1 plan" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const call = await server.store.createTask({ ...base, title: "Call", status: "open", priority: "normal", dueDate: "2026-12-22" });
      const review = await server.store.createTask({ ...base, title: "Review", status: "open", priority: "normal", dueDate: "2026-12-29" });
      await server.store.createTask({ ...base, title: "Later", status: "open", priority: "normal", dueDate: "2026-12-30" });
      const document = (await send(server.origin, { path: "/" })).body;

      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [0, 2, 0], "only the two tasks inside the window are counted");
      const due = homeCard(home, "due")!;
      assert.equal(due.label, "Due soon", "the tile reuses the approved Due soon wording");
      assert.equal(due.hint, "1 due today \u00b7 22 Dec 2026 \u2013 29 Dec 2026", "the tile names its subtotal and the full window");
      assert.deepEqual(due.rangeDays, ["2026-12-22", "2026-12-29"], "the tile marks both endpoint days");
      assert.equal(due.target, "due-soon", "the tile opens the Due soon band");
      assert.equal(homeGroupOf(home, "Tasks due soon")!.heading, "Due soon", "the band carries the same wording");
      assert.equal(homeRange(home, "Tasks due soon").text, "22 Dec 2026 \u2013 29 Dec 2026", "the band names the whole window");
      assert.deepEqual(homeRange(home, "Tasks due soon").days, ["2026-12-22", "2026-12-29"], "both endpoints are semantic dates");
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [call.id, review.id], "Call then Review, later omitted");
      assert.ok(cardLandsOn(home, due, call.id) && cardLandsOn(home, due, review.id), "the tile lands on both rows");

      // The weekly time panel keeps its own Monday-Sunday report untouched.
      const week = home.page.withAttr("data-week-panel").find((one) => attrOf(one, "data-week-panel") === "home");
      assert.notEqual(week, undefined, "Home draws its own Time this week panel");
      const heading = home.page.descendants(week).find((child) => child.tag === "h2");
      assert.match(visibleText(heading), /Time this week/, "the panel keeps its heading");
      const range = home.page.descendants(week).find((child) => child.attrs.some((entry) => entry.name === "data-week-range"));
      assert.equal(visibleText(range), "21\u201327 Dec", "Time this week still names 21-27 Dec");
    } finally {
      await server.close();
    }
  });

  it("rolls the Due soon window over the new year from Friday 25 December 2026 through 1 January 2027", async () => {
    const server = await running({ now: clockAt("2026-12-25") });
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Spring Planning Review" });
      const base = { clientId: client.id, engagementId: engagement.id };
      await server.store.createTask({ ...base, title: "Renew", status: "open", priority: "normal", dueDate: "2026-12-20" });
      const today = await server.store.createTask({ ...base, title: "Confirm the workshop agenda", status: "in_progress", priority: "normal", dueDate: "2026-12-25" });
      const waiting = await server.store.createTask({ ...base, title: "Wait for the signed scope", status: "waiting", priority: "high", dueDate: "2026-12-28" });
      const blocker = await server.store.createItem({ ...base, kind: "blocker", title: "Wait for the signed scope", state: "open" });
      const document = (await send(server.origin, { path: "/" })).body;

      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [1, 2, 1], "one overdue, two in the window and one waiting");
      const due = homeCard(home, "due")!;
      assert.equal(due.label, "Due soon");
      assert.equal(due.hint, "1 due today \u00b7 25 Dec 2026 \u2013 1 Jan 2027", "the rollover hint names both years");
      assert.deepEqual(due.rangeDays, ["2026-12-25", "2027-01-01"], "the window crosses the year on both endpoints");
      assert.equal(homeRange(home, "Tasks due soon").text, "25 Dec 2026 \u2013 1 Jan 2027", "the band matches the tile");
      assert.deepEqual(homeRange(home, "Tasks due soon").days, ["2026-12-25", "2027-01-01"]);
      assert.deepEqual(homeIdsOf(home, "Tasks due soon"), [today.id, waiting.id], "the dated waiting task is shown once, then the today task");
      assert.equal(homeIdsOf(home, "Waiting tasks").length, 0, "the waiting task is deduplicated out of the Waiting band");
      assert.equal(homeCard(home, "waiting")!.href, `#home-row-${waiting.id}`, "the Waiting tile lands on the deduplicated row");
      assert.ok(cardLandsOn(home, homeCard(home, "waiting")!, waiting.id));
      assert.equal(homeCard(home, "overdue")!.hint, "Renew", "the overdue tile names its task");
      assert.deepEqual(homeIdsOf(home, "Open blockers"), [blocker.id], "the blocker keeps its own band");
      assert.equal(homeCard(home, "overdue")!.target, "overdue");
      assert.equal(homeCard(home, "due")!.target, "due-soon");
    } finally {
      await server.close();
    }
  });

  it("counts a dated waiting task in both tiles and lists it once, with the waiting tile landing on that row", async () => {
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const waitingTask = await server.store.createTask({
        ...base, title: "Chase", status: "waiting", dueDate: "2026-12-04",
      });
      const highTask = await server.store.createTask({ ...base, title: "Decide", status: "open", priority: "high" });
      const blocker = await server.store.createItem({ ...base, kind: "blocker", title: "Access", state: "open" });
      const document = (await send(server.origin, { path: "/" })).body;

      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [1, 0, 1], "the dated waiting task counts as overdue and as waiting");
      assert.deepEqual(homeIdsOf(home, "Overdue tasks"), [waitingTask.id], "one row under Overdue");
      // The waiting group is empty, so the tile names the row it is shown in.
      assert.equal(homeCard(home, "waiting")!.href, `#home-row-${waitingTask.id}`, "the waiting tile names that row");
      assert.ok(cardLandsOn(home, homeCard(home, "waiting")!, waitingTask.id), "the Waiting tile lands on that task");
      assert.equal(titleRows(home, `/tasks/${waitingTask.id}`).length, 2, "once in the agenda and once in the journal");

      // The undated high task and the blocker keep their own linked rows.
      assert.ok(homeIdsOf(home, "High-priority tasks").includes(highTask.id));
      assert.ok(homeIdsOf(home, "Open blockers").includes(blocker.id));
    } finally {
      await server.close();
    }
  });

  it("reads Saturday, 5 December 2026 with 1/3/1 and rolls the same fixture to Sunday, 6 December 2026 with 2/2/1", async () => {
    let day = "2026-12-05";
    const server = await running({ now: () => new Date(`${day}T12:00:00`) });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Q1 plan" });
      const base = { clientId: client.id, engagementId: engagement.id };
      const overdue = await server.store.createTask({ ...base, title: "Renew", status: "open", dueDate: "2026-12-02" });
      const today = await server.store.createTask({ ...base, title: "Call", status: "open", dueDate: "2026-12-05" });
      const later = await server.store.createTask({ ...base, title: "Review", status: "open", dueDate: "2026-12-09" });
      const last = await server.store.createTask({ ...base, title: "Send", status: "open", dueDate: "2026-12-12" });
      const waiting = await server.store.createTask({ ...base, title: "Chase", status: "waiting", dueDate: "2026-12-18" });

      const document = (await send(server.origin, { path: "/" })).body;
      // The introduction states the long English spelling of the same local day
      // that selected the tasks.
      assert.ok(
        document.includes('<time datetime="2026-12-05">Saturday, 5 December 2026</time>'),
        "the request day reads in long form",
      );
      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [1, 3, 1], "one overdue, three due this week, one waiting");
      assert.match(homeCard(home, "due")!.hint, /1 due today/, "one task falls due on the request day");
      assert.equal(homeCard(home, "overdue")!.hint, "Renew", "the overdue tile names its task");
      assert.equal(homeCard(home, "waiting")!.hint, "Chase", "the waiting tile names its task");

      // The two lead bands name their own compact calendar ranges.
      assert.deepEqual(
        homeRange(home, "Overdue tasks").days,
        ["2026-12-02", "2026-12-04"],
        "the overdue band covers the earliest late date through yesterday",
      );
      assert.equal(homeRange(home, "Overdue tasks").text, "2 Dec\u20134 Dec", "the overdue range reads compactly");
      assert.deepEqual(
        homeRange(home, "Tasks due soon").days,
        ["2026-12-05", "2026-12-12"],
        "the due-soon band covers today through today plus seven",
      );
      assert.deepEqual(
        homeIdsOf(home, "Tasks due soon"),
        [today.id, later.id, last.id],
        "the due-soon group lists today, its own +4 and its own +7",
      );

      // The next local day moves both the date and the selection together.
      day = "2026-12-06";
      const next = (await send(server.origin, { path: "/" })).body;
      assert.ok(
        next.includes('<time datetime="2026-12-06">Sunday, 6 December 2026</time>'),
        "the advanced day reads in long form",
      );
      const nextHome = readHome(next);
      assert.deepEqual(homeCounts(nextHome), [2, 2, 1], "the December 5 task has turned late");
      assert.deepEqual(
        homeIdsOf(nextHome, "Overdue tasks"),
        [overdue.id, today.id],
        "the December 5 task now leads the overdue group",
      );
      assert.deepEqual(homeIdsOf(nextHome, "Tasks due soon"), [later.id, last.id]);
      assert.deepEqual(homeIdsOf(nextHome, "Waiting tasks"), [waiting.id], "the waiting task keeps its own row");
      assert.equal(homeCard(nextHome, "waiting")!.href, "#waiting", "the waiting tile names the group that holds that row");
      assert.ok(cardLandsOn(nextHome, homeCard(nextHome, "waiting")!, waiting.id), "the Waiting tile lands on the waiting task");
      assert.equal(homeCard(nextHome, "waiting")!.hint, "Chase", "the waiting tile still names its task");
    } finally {
      await server.close();
    }
  });

  it("reads three inert zeros and one sentence in an empty workspace, and keeps every start in main", async () => {
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      assert.deepEqual(homeCounts(home), [0, 0, 0], "three readable zeros");
      assert.deepEqual(home.cards.map((one) => one.href), ["", "", ""], "a zero tile is inert");
      for (const one of home.cards) {
        assert.ok(!/<a\b/.test(one.outer), "no zero tile carries a fragment");
        assert.ok(one.label !== "", "each zero tile is ordinary readable content");
      }
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "one sentence");
      // The agenda keeps its own section: one heading naming the tasks, the
      // board control opposite it, the one empty sentence in the body and the
      // creation actions below them, in that order.
      const agendaAt = document.indexOf('<section class="panel agenda">');
      assert.ok(agendaAt >= 0, "the agenda panel is drawn even with nothing in it");
      const agenda = document.slice(agendaAt, document.indexOf("</section>", agendaAt));
      const order = ["Task agenda", "Open board", "Nothing needs attention.", "Add work item", "Add a client before adding an engagement."].map(
        (text) => agenda.indexOf(text),
      );
      assert.ok(
        order.every((at) => at >= 0) && order.every((at, index) => index === 0 || at > order[index - 1]!),
        "the agenda reads heading, board control, one empty sentence, then its starts",
      );
      assert.ok(agenda.includes('href="/kanban"'), "Open board stays available");
      assert.ok(agenda.includes('href="/new/work-item"'), "Add work item stays in the agenda");
      // The zero-count Due link opens the real Due view.
      const main = document.slice(document.indexOf('<main id="main"'));
      for (const href of ["/new/task", "/new/work-item", "/clients/new"]) {
        assert.equal(main.split(`href="${href}"`).length - 1, 1, `${href} appears once in main`);
      }
      assert.ok(main.includes("Add a client before adding an engagement."), "the client prerequisite stays");
      const due = await send(server.origin, { path: "/due" });
      assert.equal(due.status, 200, "the zero-count Due link opens /due");
      // Home's own heading is the introduction's, in the one h1 inside main.
      assert.match(main, /<h1>Workspace overview<\/h1>/);
      assert.equal(main.split("<h1>").length - 1, 1, "one page heading");
    } finally {
      await server.close();
    }
  });
});

describe("home composition: one divided agenda bar and one readable featured zero", () => {
  it("draws a navy zero tile, one empty sentence between the bars, and the meeting's two linked context names", async () => {
    // D2: on 9 December 2026 the workspace holds one active client and one
    // engagement that happen to share a name, no task to show, and one meeting
    // created at the request instant. Two records that share a name still read
    // as two working links, so the equal-name case is checked by href.
    const server = await running({ now: clockAt("2026-12-09") });
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Northwind Advisory" });
      const meeting = await server.store.createMeeting({
        clientId: client.id, engagementId: engagement.id, title: "Draft the quarterly plan", date: "2026-12-09",
      });
      assert.equal(client.id, "client-1");
      assert.equal(engagement.id, "engagement-1");
      assert.equal(meeting.id, "meeting-1");

      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      // Three readable zeros; the featured tile is no dead link either.
      assert.deepEqual(homeCounts(home), [0, 0, 0], "an empty agenda reads three zeros");
      assert.deepEqual(home.cards.map((one) => one.href), ["", "", ""], "no zero tile carries a fragment");
      assert.equal(home.cards[0]!.hint, "Nothing overdue", "the empty hint reads as ordinary text");
      assert.deepEqual(home.groupOrder, ["recent-activity", "engagements"], "no attention group is drawn");

      // The featured tile keeps the navy surface, the readable count ink and
      // its painted contour artwork at both themes and both specified widths,
      // read from Chromium's own rendering of the served page. The 1366 px
      // light page is reused for the agenda frame below.
      let agenda = await browserFixture.withPage(
        { origin: server.origin, path: "/" },
        { width: 1366, theme: "light" },
        async (view) => {
          const layout = await homeLayout(view, { width: 1366, theme: "light" });
          const featured = layout.tiles[0]!;
          assert.equal(featured.card, "overdue");
          assert.equal(featured.inert, true, "1366/light: the zero tile is inert");
          assert.equal(featured.artVisible, true, "1366/light: the contours are painted with visible paths");
          assert.ok(
            sameComputedColor(featured.surface, NAVY),
            `1366/light: the navy featured surface, got ${featured.surface}`,
          );
          assert.ok(
            sameComputedColor(featured.countInk, WHITE),
            `1366/light: the count stays readable in white, got ${featured.countInk}`,
          );
          assert.equal(featured.hint, "Nothing overdue", "1366/light: the empty hint reads as ordinary text");
          return await homeAgendaLayout(view);
        },
      );
      for (const viewport of [
        { width: 390, theme: "light" as const },
        { width: 390, theme: "dark" as const },
      ]) {
        await browserFixture.withPage({ origin: server.origin, path: "/" }, viewport, async (view) => {
          const layout = await homeLayout(view, viewport);
          const featured = layout.tiles[0]!;
          assert.equal(featured.card, "overdue");
          assert.equal(featured.inert, true, `${viewport.width}/${viewport.theme}: the zero tile is inert`);
          assert.equal(featured.artVisible, true, `${viewport.width}/${viewport.theme}: the contours are painted with visible paths`);
          assert.ok(
            sameComputedColor(featured.surface, NAVY),
            `${viewport.width}/${viewport.theme}: the navy featured surface, got ${featured.surface}`,
          );
          assert.ok(
            sameComputedColor(featured.countInk, WHITE),
            `${viewport.width}/${viewport.theme}: the count stays readable in white, got ${featured.countInk}`,
          );
        });
      }

      // The agenda's one header and one footer each span the panel edge to
      // edge, with a measured inset inside them and one visible sentence between.
      assert.equal(agenda.panelEdgeToEdge, true, "the panel keeps no inline padding, so its bars run to the panel edges");
      assert.equal(agenda.headerRule.drawn, true, "the header draws its own bottom rule");
      assert.equal(agenda.headerRule.width, 1, "the header's rule is one pixel wide");
      assert.equal(agenda.footerRule.drawn, true, "the footer draws its own top rule");
      assert.equal(agenda.footerRule.width, 1, "the footer's rule is one pixel wide");
      assert.equal(agenda.bodyInsetInside, true, "the body contents carry the measured inset on both sides");
      assert.ok(agenda.bodyInset.start > 0, "the body is inset from the panel's inner start edge");
      assert.ok(agenda.bodyInset.end > 0, "the body is inset from the panel's inner end edge");
      assert.equal(agenda.emptySentence, "Nothing needs attention.", "the agenda states it once, as its own visible empty state");
      assert.equal(agenda.emptyVisible, true, "the empty sentence is visible between the bars");
      assert.equal(agenda.sentenceBetweenBars, true, "the empty sentence lies between the header and the footer");
      assert.equal(agenda.sentenceBeforeActions, true, "the empty sentence precedes the agenda's creation actions");
      assert.equal(homeEmptySentence(home), "Nothing needs attention.", "the agenda states it once, as its own empty state");
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "one sentence only");

      // The agenda head names the tasks opposite its board control, and the
      // creation actions follow the empty body.
      const agendaAt = document.indexOf('<section class="panel agenda">');
      const agendaBody = document.slice(agendaAt, document.indexOf("</section>", agendaAt));
      const order = ["Task agenda", "Open board", "Nothing needs attention.", "Add work item"].map((text) =>
        agendaBody.indexOf(text),
      );
      assert.ok(order.every((at) => at >= 0), "the agenda reads its heading, board control, sentence and start");
      assert.ok(order.every((at, index) => index === 0 || at > order[index - 1]!), "in that order");
      assert.ok(agendaBody.includes('href="/kanban"'), "Open board opens the board");
      assert.deepEqual(
        homeActionsOf(home).map((one) => [one.text, one.href]),
        [
          ["Add work item", "/new/work-item"],
          ["Add engagement for Northwind Advisory", "/clients/client-1/engagements/new"],
        ],
        "the footer offers the work start and the one client's engagement start, in that order",
      );

      // The meeting event: its own title link, its two context links in order,
      // and the past-tense action with the relative age beneath.
      const rows = home.panels.find((one) => one.panel === "activity")!.rows;
      const row = rows.find((one) => one.links.some((link) => link.href === "/meetings/meeting-1"));
      assert.notEqual(row, undefined, "the meeting's create event is listed");
      assert.equal(homeText(row!, "title"), "Draft the quarterly plan");
      assert.ok(row!.links.some((one) => one.href === "/meetings/meeting-1" && one.text === "Draft the quarterly plan"));
      // The client and engagement share one exact name, so the hierarchy is
      // ambiguous and both labels are qualified while both destinations stay.
      assert.equal(
        homeText(row!, "ancestry"),
        "Northwind Advisory (Client #1) \u00b7 Northwind Advisory (Engagement #1)",
        "both names, joined once and qualified so the two are told apart",
      );
      assert.ok(row!.links.some((one) => one.href === "/clients/client-1" && one.text === "Northwind Advisory (Client #1)"), "the client link");
      assert.ok(row!.links.some((one) => one.href === "/engagements/engagement-1" && one.text === "Northwind Advisory (Engagement #1)"), "the engagement link");
      // The two context links run in that order, client first.
      const context = row!.links.filter((one) => one.href === "/clients/client-1" || one.href === "/engagements/engagement-1");
      assert.deepEqual(
        context.map((one) => [one.href, one.text]),
        [
          ["/clients/client-1", "Northwind Advisory (Client #1)"],
          ["/engagements/engagement-1", "Northwind Advisory (Engagement #1)"],
        ],
      );
      assert.equal(homeText(row!, "meta"), "Created \u00b7 just now", "the action and the relative age share the line");
      assert.ok(row!.fields.some((one) => one.name === "meta" && one.datetime !== ""), "the stored instant is machine-readable");
    } finally {
      await server.close();
    }
  });

  it("qualifies the agenda path and each activity row's own target across three coincident levels", async () => {
    // D1 and D2: one client, one engagement and one project all share the name
    // Northwind Advisory. A draft task sits under all three, a project event
    // names the project itself and a projectless meeting names the engagement,
    // so each row says which levels it belongs to and which one it is.
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Northwind Advisory" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Northwind Advisory" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Draft",
        dueDate: "2026-12-04",
      });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff",
        date: "2026-12-05",
      });
      assert.deepEqual([client.id, engagement.id, project.id, task.id, meeting.id], [
        "client-1",
        "engagement-1",
        "project-1",
        "task-1",
        "meeting-1",
      ]);

      const home = readHome((await send(server.origin, { path: "/" })).body);
      // The Overdue group holds the draft once, with its whole qualified path.
      const overdue = homeRowsOf(home, "Overdue tasks");
      assert.deepEqual(overdue.map((row) => row.id), ["task-1"], "the draft task appears once in Overdue");
      const draftRow = overdue[0]!;
      assert.equal(homeText(draftRow, "title"), "Draft");
      assert.equal(
        homeText(draftRow, "ancestry"),
        "Northwind Advisory (Client #1)Northwind Advisory (Engagement #1)Northwind Advisory (Project #1)",
        "every level of the agenda path is qualified",
      );
      assert.deepEqual(
        draftRow.links.map((one) => [one.href, one.text]),
        [
          ["/tasks/task-1", "Draft"],
          ["/clients/client-1", "Northwind Advisory (Client #1)"],
          ["/engagements/engagement-1", "Northwind Advisory (Engagement #1)"],
          ["/projects/project-1", "Northwind Advisory (Project #1)"],
        ],
        "the path links the client, engagement and project in that order",
      );

      // Each activity row identifies its own target by its title link, so a
      // project's appearance as an ancestor can never satisfy the assertion.
      const activity = home.activityRows;
      const byTarget = (href: string) =>
        activity.find((row) =>
          row.links.some((one) => one.href === href && one.text === homeText(row, "title")),
        );
      const draftEvent = byTarget("/tasks/task-1");
      assert.notEqual(draftEvent, undefined, "the draft task's event is listed");
      assert.equal(homeText(draftEvent!, "title"), "Draft", "a task keeps its stored title");
      assert.equal(
        homeText(draftEvent!, "ancestry"),
        "Northwind Advisory (Client #1) · Northwind Advisory (Engagement #1) · Northwind Advisory (Project #1)",
        "an ambiguous task event exposes its project beside the client and engagement",
      );
      assert.deepEqual(
        draftEvent!.links.slice(1).map((one) => one.href),
        ["/clients/client-1", "/engagements/engagement-1", "/projects/project-1"],
      );

      const projectEvent = activity.find(
        (row) => homeText(row, "title") === "Northwind Advisory (Project #1)" &&
          row.links.some((one) => one.href === "/projects/project-1" && one.text === "Northwind Advisory (Project #1)"),
      );
      assert.notEqual(projectEvent, undefined, "the project event names its own target");
      assert.equal(
        homeText(projectEvent!, "ancestry"),
        "Northwind Advisory (Client #1) · Northwind Advisory (Engagement #1)",
        "only the project's actual ancestors follow its title",
      );
      assert.deepEqual(
        projectEvent!.links.map((one) => one.href),
        ["/projects/project-1", "/clients/client-1", "/engagements/engagement-1"],
        "the project is linked once, then its two parents in order",
      );

      const kickoffEvent = byTarget("/meetings/meeting-1");
      assert.notEqual(kickoffEvent, undefined, "the projectless meeting's event is listed");
      assert.equal(homeText(kickoffEvent!, "title"), "Kickoff");
      assert.equal(
        homeText(kickoffEvent!, "ancestry"),
        "Northwind Advisory (Client #1) · Northwind Advisory (Engagement #1)",
        "a projectless record ends with its engagement",
      );
      assert.deepEqual(
        kickoffEvent!.links.slice(1).map((one) => one.href),
        ["/clients/client-1", "/engagements/engagement-1"],
      );
    } finally {
      await server.close();
    }
  });
});

describe("cross-route status: one meaning for a status across Home, the profile and details", () => {
  it("shows the open task as neutral Open on Home, on the client profile and on its own detail", async () => {
    const server = await running({ now: clockAt(STATUS_TODAY) });
    try {
      const seeded = await seedStatusRoutes(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      // D1: the open task due 2 December leads Overdue at the 5 December day.
      const overdueRows = homeRowsOf(home, "Overdue tasks");
      const overdueRow = overdueRows.find((one) => one.id === seeded.openTaskId);
      assert.notEqual(overdueRow, undefined, "the open task is listed in Overdue");
      assert.deepEqual(
        overdueRow!.links.filter((one) => one.text === "Draft the quarterly plan").map((one) => one.href),
        [`/tasks/${seeded.openTaskId}`],
        "its title links its own detail",
      );
      assert.equal(homeText(overdueRow!, "status"), "Open", "the row prints the word Open");
      assert.equal(homeTone(overdueRow!, "status"), "neutral", "and carries the neutral tone");

      // The same task on the client profile keeps the same pair.
      const client = new ClientPage((await send(server.origin, { path: `/clients/${seeded.clientId}` })).body);
      const taskRow = client.tasks.find((one) => one.id === seeded.openTaskId);
      assert.notEqual(taskRow, undefined, "the profile lists the task in Current tasks");
      assert.equal(taskRow!.title, "Draft the quarterly plan", "the row links its stored title");
      assert.equal(taskRow!.href, `/tasks/${seeded.openTaskId}`, "and its own task detail");
      assert.deepEqual(taskRow!.statusBadge, { word: "Open", tone: "neutral" }, "Open in the neutral pair");

      // Its linked detail states the same meaning in the Status fact.
      assert.deepEqual(
        detailBadge((await send(server.origin, { path: `/tasks/${seeded.openTaskId}` })).body, "Status"),
        { word: "Open", tone: "neutral" },
        "the task detail's Status fact keeps Open neutral",
      );
    } finally {
      await server.close();
    }
  });

  it("shows the planned engagement as neutral Planned under Home, on the profile and on its own detail", async () => {
    const server = await running({ now: clockAt(STATUS_TODAY) });
    try {
      const seeded = await seedStatusRoutes(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const home = readHome(document);
      // D2: the engagement sits under Engagements in progress as a neutral chip.
      const panel = home.panels.find((one) => one.heading === "Engagements in progress");
      assert.notEqual(panel, undefined, "Home draws the Engagements in progress panel");
      const row = panel!.rows.find((one) => one.id === seeded.engagementId);
      assert.notEqual(row, undefined, "the planned engagement is listed there");
      assert.deepEqual(
        row!.links.filter((one) => one.text === "Q1 growth plan").map((one) => one.href),
        [`/engagements/${seeded.engagementId}`],
        "its title links its own engagement detail",
      );
      assert.equal(homeText(row!, "status"), "Planned", "the panel prints the word Planned");
      assert.equal(homeTone(row!, "status"), "neutral", "and the neutral tone");

      // The profile's engagement row shows the same pair on its name line.
      const client = new ClientPage((await send(server.origin, { path: `/clients/${seeded.clientId}` })).body);
      const engagement = client.engagement(seeded.engagementId);
      assert.notEqual(engagement, undefined, "the profile renders the engagement row");
      assert.equal(engagement!.name, "Q1 growth plan", "the row links its stored name");
      assert.equal(engagement!.href, `/engagements/${seeded.engagementId}`, "to its own detail");
      assert.deepEqual(engagement!.statusBadge, { word: "Planned", tone: "neutral" }, "Planned in the neutral pair");

      // Its detail keeps Planned neutral in the Status fact.
      assert.deepEqual(
        detailBadge((await send(server.origin, { path: `/engagements/${seeded.engagementId}` })).body, "Status"),
        { word: "Planned", tone: "neutral" },
        "the engagement detail's Status fact keeps Planned neutral",
      );
    } finally {
      await server.close();
    }
  });

  it("identifies the active client with success and the in-progress task with information", async () => {
    const server = await running({ now: clockAt(STATUS_TODAY) });
    try {
      const seeded = await seedStatusRoutes(server.store);
      // D3: the client profile names the client and badges it Active/success.
      const client = new ClientPage((await send(server.origin, { path: `/clients/${seeded.clientId}` })).body);
      assert.equal(client.header?.name, "Northwind Advisory", "the header names the client");
      assert.deepEqual(client.header?.statusBadge, { word: "Active", tone: "success" }, "Active is the success pair");

      // The in-progress task keeps the information pair in the same profile.
      const taskRow = client.tasks.find((one) => one.id === seeded.progressTaskId);
      assert.notEqual(taskRow, undefined, "the profile lists the in-progress task");
      assert.equal(taskRow!.title, "Collect last year's figures", "the row links its stored title");
      assert.equal(taskRow!.href, `/tasks/${seeded.progressTaskId}`, "to its own task detail");
      assert.deepEqual(taskRow!.statusBadge, { word: "In progress", tone: "info" }, "In progress in the info pair");

      // Following it states the same meaning in the detail's Status fact.
      assert.deepEqual(
        detailBadge((await send(server.origin, { path: `/tasks/${seeded.progressTaskId}` })).body, "Status"),
        { word: "In progress", tone: "info" },
        "the task detail's Status fact keeps In progress informative",
      );
    } finally {
      await server.close();
    }
  });
});

/**
 * The badges in one fragment: the words and the semantic tone each element
 * carries on itself, read through the shared `data-tone` hook.
 */
function badgesOfFragment(fragment: string): { label: string; tone: string }[] {
  const page = new Page(fragment);
  return page.withAttr("data-tone").map((element) => ({
    label: visibleText(element),
    tone: attrOf(element, "data-tone"),
  }));
}

// ---------------------------------------------------------------------------
// D1: one dated waiting task and one in-progress task at 5 December 2026
// ---------------------------------------------------------------------------

/**
 * One visible client holding the two D1 tasks: `Confirm the workshop agenda` in
 * progress and due 9 December, and `Wait for the signed scope` waiting and due
 * 12 December. Both fall inside the seven-day window from 5 December.
 */
async function seedDecemberTasks(store: Store): Promise<{
  readonly clientId: string;
  readonly engagementId: string;
  readonly confirmId: string;
  readonly waitId: string;
}> {
  const client = await store.createClient({ name: "Northwind Advisory" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
  assert.equal(client.id, "client-1");
  const base = { clientId: client.id, engagementId: engagement.id, owner: "Ada" };
  const confirm = await store.createTask({
    ...base,
    title: "Confirm the workshop agenda",
    status: "in_progress",
    dueDate: "2026-12-09",
  });
  const wait = await store.createTask({
    ...base,
    title: "Wait for the signed scope",
    status: "waiting",
    dueDate: "2026-12-12",
  });
  return { clientId: client.id, engagementId: engagement.id, confirmId: confirm.id, waitId: wait.id };
}

describe("D1: a blue Due soon deadline beside an amber Waiting workflow state", () => {
  it("keeps the deadline blue in the Board, the List and the profile, and Waiting amber", async () => {
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const seeded = await seedDecemberTasks(server.store);
      const restore = withSystemClock(clockAt("2026-12-05"));
      try {
        // The Board: each card lands in its own lane and its face and its
        // disclosed Due date fact carry the same blue deadline badge.
        const board = readKanban((await send(server.origin, { path: "/kanban" })).body);
        assert.equal(laneOfTask(board, seeded.confirmId), "in_progress");
        assert.equal(laneOfTask(board, seeded.waitId), "waiting");
        const confirmCard = cardOfId(board, seeded.confirmId)!;
        assert.equal(confirmCard.title, "Confirm the workshop agenda");
        assert.equal(confirmCard.date, "Wed 9 Dec 2026 Due soon");
        assert.deepEqual({ label: confirmCard.attention, tone: confirmCard.attentionTone }, { label: "Due soon", tone: "info" });
        assert.deepEqual(confirmCard.disclosedDue, { label: "Due soon", tone: "info" });
        const waitCard = cardOfId(board, seeded.waitId)!;
        assert.equal(waitCard.title, "Wait for the signed scope");
        assert.equal(waitCard.date, "Sat 12 Dec 2026 Due soon");
        assert.deepEqual(waitCard.faceBadges, [{ label: "Due soon", tone: "info" }],
          "the waiting card carries its deadline badge alone, never a second amber cue");
        assert.deepEqual(waitCard.disclosedDue, { label: "Due soon", tone: "info" });

        // The List: the workflow status and the deadline are separate facts.
        const list = readCollection((await send(server.origin, { path: "/tasks" })).body, "tasks");
        const confirmRow = list.row(seeded.confirmId)!;
        assert.deepEqual(badgesOfFragment(confirmRow.field("Status")!.markup), [{ label: "In progress", tone: "info" }]);
        assert.deepEqual(badgesOfFragment(confirmRow.field("Due date")!.markup), [{ label: "Due soon", tone: "info" }]);
        assert.equal(confirmRow.field("Due date")!.text, "Wed 9 Dec 2026 Due soon");
        const waitRow = list.row(seeded.waitId)!;
        assert.deepEqual(badgesOfFragment(waitRow.field("Status")!.markup), [{ label: "Waiting", tone: "warning" }],
          "Waiting keeps its amber workflow chip in Status");
        assert.deepEqual(badgesOfFragment(waitRow.field("Due date")!.markup), [{ label: "Due soon", tone: "info" }],
          "while its deadline reads blue in Due date");

        // The profile: each row keeps its workflow chip and states its own
        // urgency line separately.
        const profileHtml = (await send(server.origin, { path: `/clients/${seeded.clientId}` })).body;
        const profile = new ClientPage(profileHtml);
        const confirmProfile = profile.tasks.find((one) => one.id === seeded.confirmId)!;
        assert.equal(confirmProfile.title, "Confirm the workshop agenda");
        assert.deepEqual(confirmProfile.statusBadge, { word: "In progress", tone: "info" });
        assert.equal(confirmProfile.datetime, "2026-12-09");
        assert.equal(confirmProfile.urgency, "Due soon");
        const waitProfile = profile.tasks.find((one) => one.id === seeded.waitId)!;
        assert.equal(waitProfile.title, "Wait for the signed scope");
        assert.deepEqual(waitProfile.statusBadge, { word: "Waiting", tone: "warning" });
        assert.equal(waitProfile.datetime, "2026-12-12");
        assert.equal(waitProfile.urgency, "Due soon", "the deadline has its own urgency line");
        // The two facts resolve to different inks in both themes, read from the
        // live client profile inside the seeded Waiting record's own row.
        for (const theme of ["light", "dark"] as const) {
          await onRoute(server.origin, `/clients/${seeded.clientId}`, 1366, theme, async (view) => {
            const tokens = await boardTokens(view);
            const row = view
              .locator('[data-work-group="current-tasks"] [data-record-id="' + seeded.waitId + '"]')
              .first();
            const badge = row.locator('[data-fact="status"] [data-tone]').first();
            const urgency = row.locator('[data-fact="urgency"]').first();
            const statusInk = (await restingStyle(view, badge, ["color"]))["color"] ?? "";
            const urgencyInk = (await restingStyle(view, urgency, ["color"]))["color"] ?? "";
            assert.ok(sameComputedColor(urgencyInk, tokens.info), `${theme}: the urgency line is blue`);
            assert.ok(sameComputedColor(statusInk, tokens.warning), `${theme}: the Waiting chip keeps its amber ink`);
            assert.ok(!sameComputedColor(statusInk, urgencyInk), `${theme}: Waiting's chip and the deadline line are told apart`);
          });
        }
      } finally {
        restore();
      }
    } finally {
      await server.close();
    }
  });
});
