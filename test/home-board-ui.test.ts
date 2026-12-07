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
import { cardsOf, faceOf, optionsOf } from "./fixtures/board-card.ts";
import { parseForm, unescapeHtml } from "./fixtures/transcript-http.ts";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { renderBoard } from "../src/kanban-pages.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import {
  HOME_GROUP_IDS,
  homeGroup,
  readHome,
  homeCounts,
  homeIdsOf,
  homeRowsOf,
  homeText,
  homeTone,
  homeDay,
  homeCard,
  cardLandsOn,
} from "./home-groups.ts";

// ---------------------------------------------------------------------------
// The temporary workspaces and the fixed clock
// ---------------------------------------------------------------------------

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

function sectionOf(document: string, title: string): string {
  const at = document.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  assert.ok(at >= 0, `Home shows ${title}`);
  const end = document.indexOf("</section>", at);
  return document.slice(at, end < 0 ? undefined : end);
}

/** The `<li class="row">` rows of one section, in document order. */
function rowsOf(section: string): string[] {
  return [...section.matchAll(/<li class="row"[^>]*>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

/** The compact engagement tiles of one section, in document order. */
function engagementTilesOf(section: string): string[] {
  return [...section.matchAll(/<div class="mini-eng"[^>]*>([\s\S]*?)<\/div>/g)].map((match) => match[1]);
}

/** The record ids one section links, in document order, for one family. */
function linkedIds(section: string, family: string): string[] {
  return [...section.matchAll(new RegExp(`href="/${family}/([^"/]+)"`, "g"))].map((match) =>
    unescapeHtml(match[1]),
  );
}

/**
 * The agenda group heading texts Home renders, in document order. The panel's
 * own `Task agenda` head and the secondary panel's feed and overview headings
 * are not agenda groups, so they are read separately by their own tests.
 */
/**
 * The selector names of the Home groups the page actually draws, in document
 * order: each agenda group is read by its stable fragment id and each companion
 * panel by its own, so the check follows the page's own destinations rather than
 * the short display labels its bands carry.
 */
function headingsOf(document: string): string[] {
  const ids = [...document.matchAll(/<section class="(?:group agenda-group|panel [^"]*)"[^>]*?\sid="([^"]+)"/g)].map(
    (match) => match[1],
  );
  return ids.map((id) => {
    const title = Object.keys(HOME_GROUP_IDS).find((name) => HOME_GROUP_IDS[name] === id);
    assert.ok(title !== undefined, `the drawn group ${id} has a selector name`);
    return title!;
  });
}

/** One board lane, from its counted heading to the close of its section. */
function columnOf(document: string, heading: string): string {
  const at = document.search(new RegExp(`<h2>${escapeHtml(heading)} \\d+<\\/h2>`));
  assert.ok(at >= 0, `the board shows the ${heading} lane`);
  const start = document.lastIndexOf('<section class="board-column', at);
  assert.ok(start >= 0, "the heading sits inside its lane");
  const end = document.indexOf("</section>", at);
  return document.slice(start, end < 0 ? undefined : end);
}


/** The title element id each card carries and the form that names it. */
function titleIdsOf(cards: readonly string[]): string[] {
  return cards.map((card) => {
    const match = /<p class="card-title" id="([^"]+)">/.exec(card);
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
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Finished",
    status: "done",
    priority: "low",
    owner: "Sam",
    dueDate: "2028-02-29",
  });
  return { taskId: task.id, clientId: client.id, engagementId: engagement.id, projectId: project.id };
}

// ---------------------------------------------------------------------------
// Home: rows, badges and dates
// ---------------------------------------------------------------------------

describe("home rows: the same task facts as one compact row", () => {
  it("shows the leap-day row once per qualifying section with escaped title, owner, badge, plain priority and semantic date", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(server.store);
      const home = await send(server.origin, { path: "/" });
      assert.equal(home.status, 200);
      const document = home.body;
      assert.match(String(home.headers["content-security-policy"]), /default-src 'none'/);
      assert.doesNotMatch(document, /<script\b/);
      assert.doesNotMatch(document, /\son[a-z]+="/);

      // Each task is shown once, in the first attention group it qualifies for.
      const reviewRows = rowsOf(homeGroup(document, "Overdue tasks")).filter((row) =>
        row.includes(`href="/tasks/${seeded.reviewId}"`),
      );
      assert.equal(reviewRows.length, 1, "Review <A> appears exactly once in Overdue tasks");
      assert.equal(document.split(`href="/tasks/${seeded.reviewId}"`).length - 1, 2, "once in attention and once in the journal");
      // The dated review task appears in the high-priority group only if it
      // were not already shown; it is not, so that group holds the other three.
      assert.equal(
        rowsOf(homeGroup(document, "High-priority tasks")).filter((row) => row.includes(`href="/tasks/${seeded.reviewId}"`)).length,
        0,
        "the review task is not repeated in High-priority tasks",
      );
      for (const title of ["Overdue tasks"]) {
        const rows = rowsOf(homeGroup(document, title)).filter((row) => row.includes(`href="/tasks/${seeded.reviewId}"`));
        assert.equal(rows.length, 1, `Review <A> appears exactly once in ${title}`);
        const row = rows[0];
        assert.ok(row.includes(escapeHtml("Review <A>")), "the title is escaped text, never markup");
        assert.ok(!row.includes("<A>"), "the title's angle brackets never become markup");
        // Status is the shared info badge with its human wording.
        assert.match(row, /<span class="badge badge-info" data-tone="info">In progress<\/span>/);
        // Priority is its own glyph beside plain enum wording, never a badge.
        assert.match(row, /<span class="priority high">[\s\S]*?High/);
        assert.doesNotMatch(row, /badge[^>]*>High/);
        // The stored owner is literal text, its underscore and ampersand kept.
        assert.ok(row.includes(escapeHtml("on_hold & Co")), "the owner survives literally");
        // The date is one semantic element: the exact stored day in `datetime`,
        // the accessible full date in `title` and a compact written day.
        assert.ok(row.includes('<time datetime="2028-02-29" title="Tue 29 Feb 2028">29 Feb</time>'));
        // The late date takes the row's own late ink rather than a badge.
        assert.match(row, /<span class="date late">/);
        // The actual client, engagement and project, each linked, slash-separated.
        assert.ok(row.includes(`<a href="/clients/${seeded.clientId}">Northwind &amp; Sons</a>`), "client link");
        assert.ok(row.includes(`<a href="/engagements/${seeded.engagementId}">Retainer</a>`), "engagement link");
        assert.ok(row.includes(`<a href="/projects/${seeded.projectId}">Rollout</a>`), "project link");
        assert.match(row, /<span class="ancestry">[\s\S]*<\/span>/);
      }

      // A projectless row invents no project link.
      const projectlessRows = rowsOf(homeGroup(document, "High-priority tasks")).filter((row) =>
        row.includes(`href="/tasks/${seeded.projectlessId}"`),
      );
      assert.equal(projectlessRows.length, 1);
      assert.ok(!projectlessRows[0].includes("/projects/"), "a projectless task has no project link");
      assert.ok(projectlessRows[0].includes("No due date"), "an undated task says so");
      assert.doesNotMatch(projectlessRows[0], /<time\b/, "an undated task carries no time element");
      assert.doesNotMatch(projectlessRows[0], /data-tone="(danger|warning)"/, "an undated task has no attention badge");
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
      // The overdue range runs from the first selected overdue task through
      // yesterday; the due-soon range runs today through today + 7.
      const overdueRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Overdue tasks"));
      assert.notEqual(overdueRange, null);
      assert.deepEqual(
        [...overdueRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2028-02-29", "2028-02-29"],
      );
      assert.ok(
        overdueRange![1].includes(
          '<time datetime="2028-02-29" title="Tue 29 Feb 2028">29 Feb</time>\u2013<time datetime="2028-02-29" title="Tue 29 Feb 2028">29 Feb</time>',
        ),
        "the overdue band names its own range compactly",
      );
      const soonRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Tasks due soon"));
      assert.notEqual(soonRange, null);
      assert.deepEqual(
        [...soonRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2028-03-01", "2028-03-08"],
      );
      assert.ok(
        soonRange![1].includes(
          '<time datetime="2028-03-01" title="Wed 1 Mar 2028">1 Mar</time>\u2013<time datetime="2028-03-08" title="Wed 8 Mar 2028">8 Mar</time>',
        ),
        "the due-soon band names its own range compactly",
      );
      // Both in-range tasks are unfinished and their dates are inside the band.
      const soonRows = rowsOf(homeGroup(document, "Tasks due soon"));
      assert.deepEqual(linkedIds(homeGroup(document, "Tasks due soon"), "tasks"), [seeded.soonId, seeded.endOfWindowId]);
      for (const row of soonRows) {
        assert.ok(row.includes('title="Wed 1 Mar 2028"') || row.includes('title="Wed 8 Mar 2028"'), "each row names its own date");
      }
      // A task due past the horizon has no attention badge, and one due inside
      // the window does; both are dated.
      const laterRow = rowsOf(homeGroup(document, "High-priority tasks")).find((row) =>
        row.includes(`href="/tasks/${seeded.laterId}"`),
      );
      assert.ok(laterRow !== undefined, "the March 9 task is listed as high priority");
      assert.ok(laterRow!.includes('<time datetime="2028-03-09" title="Thu 9 Mar 2028">9 Mar</time>'));
      assert.doesNotMatch(laterRow!, /data-tone="(danger|warning)"/, "a later task has no attention badge");
      // The tiles count the whole selection, not the displayed rows: the
      // overdue high-priority review task still counts once as overdue.
      const tiles = tilesOf(document);
      assert.deepEqual(tiles.map((one) => one.count), [1, 2, 0], "the tiles count the whole selection");
      // Every summary tile reaches a fragment in this page, or stays inert.
      assert.equal(tiles[0].href, "#overdue");
      assert.equal(tiles[1].href, "#due-soon");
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
      const followUps = rowsOf(homeGroup(document, "Open follow-ups"));
      assert.equal(followUps.length, 1);
      assert.ok(followUps[0].includes(`href="/items/${seeded.followUpId}"`));
      assert.ok(followUps[0].includes('Follow-up'));
      assert.match(followUps[0], /<span class="badge badge-info" data-tone="info">Open<\/span>/);
      assert.doesNotMatch(followUps[0], /badge[^>]*>Follow-up</, "kind is plain text, never a status badge");
      const waitingItems = rowsOf(homeGroup(document, "Open waiting items"));
      assert.equal(waitingItems.length, 1);
      assert.ok(waitingItems[0].includes(`href="/items/${seeded.waitingItemId}"`));
      assert.ok(waitingItems[0].includes('>Waiting<'));
      assert.match(waitingItems[0], /<span class="badge badge-info" data-tone="info">Open<\/span>/);
      assert.doesNotMatch(waitingItems[0], /badge[^>]*>Waiting</, "the waiting kind is plain text");
      assert.ok(waitingItems[0].includes("on_review"), "a stored underscore survives literally");
      // The item detail pages carry the same status markup for the same record.
      for (const [id, kind] of [
        [seeded.followUpId, "Follow-up"],
        [seeded.waitingItemId, "Waiting"],
      ] as const) {
        const detail = await send(server.origin, { path: `/items/${id}` });
        assert.equal(detail.status, 200);
        assert.ok(detail.body.includes(kind), `${kind} is the detail page's own kind wording`);
        assert.match(detail.body, /<span class="badge badge-info" data-tone="info">Open<\/span>/);
      }
      // An on-hold engagement is a warning badge with its human wording.
      const engagements = engagementTilesOf(homeGroup(document, "Engagements in progress"));
      const onHold = engagements.find((row) => row.includes(`href="/engagements/${seeded.onHoldId}"`));
      assert.ok(onHold !== undefined, "the on-hold engagement is listed");
      assert.match(onHold!, /<span class="badge badge-warning" data-tone="warning">On hold<\/span>/);
      assert.doesNotMatch(onHold!, /on_hold/, "the stored token never reaches the reader");
    } finally {
      await server.close();
    }
  });

  it("keeps the populated groups in order, the row structure and the one attention sentence", async () => {
    const populated = await running({ now: fixedClock() });
    try {
      const seeded = await seedRows(populated.store);
      const document = (await send(populated.origin, { path: "/" })).body;
      // Only the groups with a displayed row are drawn: each task appears once,
      // in the first qualifying group, and empty groups are suppressed.
      assert.deepEqual(headingsOf(document), [
        "Overdue tasks",
        "Tasks due soon",
        "High-priority tasks",
        "Open waiting items",
        "Open follow-ups",
        "Recent activity",
        "Engagements in progress",
      ]);
      const home = readHome(document);
      for (const title of ["Tasks due soon", "Open follow-ups", "Open waiting items"]) {
        // One list per group, holding exactly the records that group's own
        // anchors name, each once.
        const rows = homeRowsOf(home, title);
        assert.ok(rows.length > 0, `${title} holds its rows`);
        assert.deepEqual(
          rows.map((row) => row.id),
          linkedIds(homeGroup(document, title), title.startsWith("Open") ? "items" : "tasks"),
          `${title} shows each of its records once`,
        );
      }
      // The two secondary panels are named sections of their own, each with its
      // own heading and its own rows read from their own hooks.
      const panels = home.panels.map((one) => one.panel);
      assert.deepEqual(panels, ["activity", "engagements"], "two companion panels");
      assert.equal(home.panels[0]!.heading, "Recent activity");
      assert.ok(home.panels[0]!.rows.length > 0, "the journal lists its rows");
      assert.equal(home.panels[1]!.heading, "Engagements in progress");
      assert.ok(home.panels[1]!.rows.length > 0, "the engagements panel lists its rows");
      // The overdue review task leads, because it is the first group it qualifies for.
      assert.deepEqual(linkedIds(homeGroup(document, "Tasks due soon"), "tasks"), [seeded.soonId, seeded.endOfWindowId]);
      assert.deepEqual(linkedIds(homeGroup(document, "Open follow-ups"), "items"), [seeded.followUpId]);
      assert.deepEqual(linkedIds(homeGroup(document, "Open waiting items"), "items"), [seeded.waitingItemId]);
      // The high-priority group keeps the selector's order, without a repeat of
      // the dated task that already leads its own overdue/due-soon row.
      assert.deepEqual(linkedIds(homeGroup(document, "High-priority tasks"), "tasks"), [
        seeded.laterId,
        seeded.projectlessId,
        seeded.undatedId,
      ]);
      assert.deepEqual(
        linkedIds(homeGroup(document, "Engagements in progress"), "engagements"),
        [seeded.onHoldId, seeded.engagementId],
      );
      // No empty group heading and no empty-state sentence is drawn at all.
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
      assert.deepEqual(headingsOf(document), []);
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(!document.includes("No recorded activity yet."));
      assert.ok(document.includes('<h1>Workspace overview</h1>'));
      assert.ok(document.includes('<time datetime="2028-03-01">Wednesday, 1 March 2028</time>'));
      assert.ok(!document.includes('class="due-summary"'), "no dated count line is drawn");
      // The navigation keeps its live Due destination even with nothing to count.
      assert.match(document, /<a href="\/due"/);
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
      const section = homeGroup(document, "Recent activity");
      const rows = rowsOf(section);
      assert.ok(rows.length >= 4, "every recorded event is listed");
      const byAction = (label: string): string[] => rows.filter((row) => row.includes(`<span class="action">${label}</span>`));
      for (const [label, action] of [
        ["Created", "create"],
        ["Edited", "edit"],
        ["Archived", "archive"],
        ["Restored", "restore"],
      ] as const) {
        const matching = byAction(label);
        assert.ok(matching.length >= 1, `${action} reads ${label}`);
        if (action !== "create") assert.equal(matching.length, 1, `${action} reads ${label} exactly once`);
        const row = action === "create" ? matching.find((one) => one.includes(`>Edited</a>`))! : matching[0];
        assert.notEqual(row, undefined, `${label} row names the task`);
        assert.ok(row.includes(`<span class="target"><a href="/tasks/${task.id}" class="ui-link">Edited</a></span>`), `${label} links its target`);
        assert.ok(row.includes(`client <a href="/clients/${client.id}">Acme</a>`), `${label} links its client`);
        assert.ok(row.includes(`engagement <a href="/engagements/${engagement.id}">Delivery</a>`), `${label} links its engagement`);
      }
      // Every row carries its full stored instant as the datetime attribute and
      // a relative age, never an absolute UTC clock, as its visible text.
      for (const row of rows) {
        const time = /<time datetime="([^"]+)">([^<]+)<\/time>/.exec(row);
        assert.notEqual(time, null, "each activity row carries one time element");
        assert.match(time![1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.match(time![2], /^(just now|in \d+ (min|hr|days?)|\d+ (min|hr|days?) ago)$/);
        assert.doesNotMatch(time![2], /UTC/, "the visible timestamp carries no absolute UTC clock");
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
      assert.ok(page.html.includes('<span class="action">Created</span>'));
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
        const boardAt = board.body.indexOf('<div class="board"');
        assert.ok(boardAt >= 0, `${path} renders the board grid`);
        assert.deepEqual(
          [...board.body.slice(boardAt).matchAll(/<h2>([^<]+)<\/h2>/g)].map((match) =>
            unescapeHtml(match[1]).replace(/ \d+$/, ""),
          ),
          ["Open", "In progress", "Waiting", "Done"],
          `${path} keeps the four counted lanes in order`,
        );
        const inProgress = columnOf(board.body, "In progress");
        const cards = cardsOf(inProgress).filter((card) => card.includes(`href="/tasks/${seeded.reviewId}"`));
        assert.equal(cards.length, 1, `${path} shows the task once in In progress`);
        assert.equal(cardsOf(columnOf(board.body, "Open")).filter((card) => card.includes(`/tasks/${seeded.reviewId}`)).length, 0);
        assert.equal(cardsOf(columnOf(board.body, "Done")).filter((card) => card.includes(`/tasks/${seeded.reviewId}`)).length, 0);
        const card = cards[0];
        // The closed face carries the decisions only: the escaped title, the
        // plain priority, the stored owner and the readable dated `time` with
        // its attention badge. Status is the lane heading, never repeated.
        const face = faceOf(card);
        assert.ok(face.includes(escapeHtml("Review <A>")), "the title is escaped");
        assert.match(
          face,
          /<p class="card-facts"><span class="card-priority">High<\/span><span class="card-owner">on_hold &amp; Co<\/span><span class="card-date"><time datetime="2028-02-29">Tue 29 Feb 2028<\/time> <span class="badge badge-danger" data-tone="danger">Overdue<\/span><\/span><\/p>/,
        );
        assert.doesNotMatch(face, /<dl|<dt>|<dd>|<select|<form|badge-info/);
        // The ancestry is the same set of links as on Home, inside Task options.
        const options = optionsOf(card);
        assert.match(options, /<details class="card-options"><summary>Task options<\/summary>/);
        assert.match(options, new RegExp(`<dt>Client<\/dt><dd><a href="/clients/${seeded.clientId}"[^>]*>Northwind &amp; Sons<\/a><\/dd>`));
        assert.match(options, new RegExp(`<dt>Engagement<\/dt><dd><a href="/engagements/${seeded.engagementId}"[^>]*>Retainer<\/a><\/dd>`));
        assert.match(options, new RegExp(`<dt>Project<\/dt><dd><a href="/projects/${seeded.projectId}"[^>]*>Rollout<\/a><\/dd>`));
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
      // Each lane is one counted heading; a populated lane adds its list of
      // compact li.row.board-card rows and nothing else.
      assert.match(text, /<h2>Open 0<\/h2><\/section>/);
      assert.match(text, /<h2>Done 1<\/h2><ul class="rows"><li class="row board-card">/);
      assert.ok(!text.includes('class="card-list"'), "no lane keeps the panel list");
      // No lane repeats a subtitle or an empty-state sentence.
      assert.doesNotMatch(text, /column-context|empty-state|No actionable tasks|No completed tasks|No waiting tasks/);
      assert.equal(cardsOf(columnOf(text, "Open")).length, 0, "the open lane is empty");
      assert.equal(cardsOf(columnOf(text, "Done")).length, 1, "the done lane holds its task");
      // The scope's own membership: a client board holds the client's work.
      const clientBoard = await send(server.origin, { path: `/clients/${seeded.clientId}/kanban` });
      assert.equal(clientBoard.status, 200);
      assert.equal(cardsOf(columnOf(clientBoard.body, "Waiting")).length, 1);
      const projectBoard = await send(server.origin, { path: `/projects/${seeded.projectId}/kanban` });
      assert.equal(cardsOf(columnOf(projectBoard.body, "Waiting")).length, 1);
      // A blank owner and an absent project are omitted from the face and named
      // as unset inside Task options.
      const dueSoonCard = cardsOf(columnOf(text, "In progress"))[0];
      assert.doesNotMatch(faceOf(dueSoonCard), /card-owner/);
      const dueSoonOptions = optionsOf(dueSoonCard);
      assert.match(dueSoonOptions, /<dt>Owner<\/dt><dd><em>\(none\)<\/em><\/dd>/);
      assert.match(dueSoonOptions, /<dt>Project<\/dt><dd><em>\(no project\)<\/em><\/dd>/);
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
      await seedBoard(server.store);
      const document = (await send(server.origin, { path: "/kanban" })).body;
      const waiting = cardsOf(columnOf(document, "Waiting"))[0];
      // The lane says Waiting in words; the face keeps only the task's own
      // attention badge, which stays danger even inside the waiting lane.
      assert.match(waiting, /<span class="badge badge-danger" data-tone="danger">Overdue<\/span>/);
      assert.doesNotMatch(faceOf(waiting), /badge-warning/, "status is the lane heading, not a face badge");
      const soon = cardsOf(columnOf(document, "In progress"))[0];
      assert.match(soon, /<span class="badge badge-warning" data-tone="warning">Due soon<\/span>/);
      const done = cardsOf(columnOf(document, "Done"))[0];
      assert.ok(done.includes('<time datetime="2028-02-29">Tue 29 Feb 2028</time>'));
      assert.doesNotMatch(done, /data-tone="(danger|warning)"/, "a done task earns no attention badge");
      // No column-wide badge rule can recolour them.
      assert.doesNotMatch(document, /\.column-(open|in_progress|waiting|done) \.badge\{/);
      assert.match(document, /\.column-waiting h2\{color:var\(--warning-text\)\}/);
      assert.match(document, /\.column-done h2\{color:var\(--success-text\)\}/);
      // The tokens the badges resolve to are declared once per theme.
      assert.match(document, /--warning-bg:#fff6dd/);
      assert.match(document, /@media \(prefers-color-scheme:dark\)\{:root\{[^}]*--warning-bg:#2e2410/);
      // Shrinkable columns, wrapping and full-width move buttons.
      assert.match(document, /@media \(max-width:1000px\)\{\.board\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}\}/);
      assert.match(document, /@media \(max-width:560px\)\{\.board\{grid-template-columns:minmax\(0,1fr\)\}\}/);
      assert.match(document, /\.move-form button\{[^}]*width:100%/);
      assert.match(document, /\.board-card \.card-options-fields dd\{[^}]*min-width:0/);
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
      const board = await send(server.origin, { path: "/kanban" });
      const openCards = cardsOf(columnOf(board.body, "Open"));
      assert.ok(openCards.length >= 2, "both identical titles are on the open column");
      const ids = titleIdsOf(openCards);
      assert.equal(new Set(ids).size, ids.length, "every title id is unique");
      for (const id of ids) assert.doesNotMatch(id, /\s/, "an id never carries whitespace");
      for (const card of openCards) {
        const titleId = /<p class="card-title" id="([^"]+)">/.exec(card)![1];
        const form = moveFormOf(optionsOf(card));
        assert.ok(form.text.includes(`aria-labelledby="${titleId}"`), "the form names its own title");
        assert.ok(card.includes(`<p class="card-title" id="${titleId}"><a href="/tasks/`), "the title element exists once");
        const selectId = /<select id="([^"]+)" name="status">/.exec(form.text)?.[1];
        assert.ok(selectId !== undefined, "the select has its own id");
        assert.ok(form.text.includes(`<label for="${selectId}">Move to</label>`), "the label points at its own select");
        // Exactly the four options, in board order, raw values and human labels.
        const options = [...form.text.matchAll(/<option value="([^"]+)"( selected)?>([^<]+)<\/option>/g)].map((match) => ({
          value: match[1],
          selected: match[2] === " selected",
          label: unescapeHtml(match[3]),
        }));
        assert.deepEqual(
          options.map((option) => `${option.value}=${option.label}`),
          ["open=Open", "in_progress=In progress", "waiting=Waiting", "done=Done"],
        );
        assert.equal(options.filter((option) => option.selected).length, 1, "exactly the current status is selected");
        assert.equal(options.find((option) => option.selected)!.value, "open");
        // The bottom control is a native outlined Move submit.
        assert.match(form.text, /<\/select><button type="submit">Move<\/button><\/form>$/);
        assert.doesNotMatch(form.text, /class="action-primary"/, "the move button is outlined, not filled");
        // The action and hidden fields are the task's own.
        assert.equal(form.controls.get("scopeKind"), "all");
        assert.equal(form.controls.get("scopeId"), "");
        assert.ok([twinA.id, twinB.id].includes(form.controls.get("id")!), "each form asserts its own task");
        assert.equal(form.controls.get("clientId"), seeded.clientId);
      }
      // The project board's form posts to its own task and carries that scope.
      const projectCards = cardsOf(columnOf(document, "Waiting"));
      const projectForm = moveFormOf(optionsOf(projectCards[0]));
      assert.equal(projectForm.controls.get("scopeKind"), "project");
      assert.equal(projectForm.controls.get("scopeId"), seeded.projectId);
      assert.match(projectForm.action, /^\/tasks\/[^/]+\/move$/);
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
      const card = cardsOf(columnOf(board.body, "Waiting"))[0];
      const form = moveFormOf(optionsOf(card));
      assert.equal(form.controls.get("status"), "waiting");
      form.controls.set("status", "done");
      const reply = await send(server.origin, { method: "POST", path: form.action, form: Object.fromEntries(form.controls) });
      assert.equal(reply.status, 303);
      assert.equal(reply.headers["location"], `/projects/${seeded.projectId}/kanban`);
      const after = await send(server.origin, { path: `/projects/${seeded.projectId}/kanban` });
      assert.equal(cardsOf(columnOf(after.body, "Done")).filter((one) => one.includes(`/tasks/${seeded.taskId}`)).length, 1);
      assert.equal(cardsOf(columnOf(after.body, "Waiting")).length, 0);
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
      const card = cardsOf(columnOf(board.body, "Waiting"))[0];
      const form = moveFormOf(optionsOf(card));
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

/** The attention area: Home's main content before the secondary panel. */
function attentionOf(document: string): string {
  const start = document.indexOf('<main id="main"');
  const main = document.slice(start, document.indexOf("</main>", start));
  const at = main.indexOf('<div class="home-panel home-secondary">');
  return at < 0 ? main : main.slice(0, at);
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
      const attention = attentionOf(document);
      // The tiles carry the counts, each from the whole selection, and the
      // navigation keeps its live Due destination.
      assert.deepEqual(homeCounts(home), [1, 1, 1], "the counts come from the whole selection");
      // The live Due destination stays in the navigation, outside main.
      assert.match(document, /<a href="\/due"[^>]*>[\s\S]*?Due<\/span>/);
      assert.equal(attention.split(`href="/tasks/${ids.renewId}"`).length - 1, 1, "Renew once");
      assert.equal(attention.split(`href="/tasks/${ids.replyId}"`).length - 1, 1, "Reply once");
      assert.equal(attention.split(`href="/items/${ids.accessId}"`).length - 1, 1, "Access once");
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

      // The rows keep their ancestry and the tasks their owner and due date.
      assert.ok(renew.links.some((one) => one.href === `/projects/${ids.projectId}` && one.text === "Rollout"));
      assert.ok(renew.links.some((one) => one.href === `/clients/${ids.clientId}` && one.text === "Northwind & Sons"));
      assert.ok(renew.links.some((one) => one.href === `/engagements/${ids.engagementId}` && one.text === "Retainer <2026>"));
      assert.ok(homeText(renew, "owner").includes("Ada"), "the stored owner is shown");
      assert.equal(homeDay(reply), "2026-12-09");
      assert.equal(homeText(renew, "status"), "Open");

      // The duplicate groups are absent because their records already lead.
      assert.ok(!document.includes('id="high-priority"'), "no duplicate high-priority group");
      assert.ok(!document.includes('id="waiting"'), "no duplicate waiting group");
    } finally {
      await server.close();
    }
  });

  it("keeps the range endpoints as two semantic dates each, with their readable text", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      await seedComposed(server.store);
      const document = (await send(server.origin, { path: "/" })).body;
      const overdueRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Overdue tasks"));
      assert.notEqual(overdueRange, null);
      assert.deepEqual(
        [...overdueRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-03", "2026-12-03"],
      );
      assert.ok(
        overdueRange![1].includes(
          '<time datetime="2026-12-03" title="Thu 3 Dec 2026">3 Dec</time>\u2013<time datetime="2026-12-03" title="Thu 3 Dec 2026">3 Dec</time>',
        ),
        "the overdue band names its own range compactly",
      );
      const soonRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Tasks due soon"));
      assert.notEqual(soonRange, null);
      assert.deepEqual(
        [...soonRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-04", "2026-12-11"],
      );
      assert.ok(
        soonRange![1].includes(
          '<time datetime="2026-12-04" title="Fri 4 Dec 2026">4 Dec</time>\u2013<time datetime="2026-12-11" title="Fri 11 Dec 2026">11 Dec</time>',
        ),
        "the due-soon band names its own range compactly",
      );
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
      assert.deepEqual(linkedIds(homeGroup(document, "Overdue tasks"), "tasks"), [ids.renewId]);
      assert.deepEqual(linkedIds(homeGroup(document, "High-priority tasks"), "tasks"), [undated.id]);
      const row = rowsOf(homeGroup(document, "High-priority tasks"))[0];
      assert.ok(row.includes("No due date"), "an undated task says so");
      assert.doesNotMatch(row, /<time\b/, "an undated task carries no time element");
    } finally {
      await server.close();
    }
  });

  it("drops a created task's row once its engagement is archived", async () => {
    const server = await running({ now: clockAt(COMPOSED_TODAY) });
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      // The Add task start leads to the real chooser and the scoped form.
      const home = await send(server.origin, { path: "/" });
      const addTask = /<a href="([^"]+)" class="action-primary primary-add ui-link">[\s\S]*?<span>Add task<\/span><\/a>/.exec(home.body);
      assert.notEqual(addTask, null, "Home offers one Add task start");
      const chooser = await send(server.origin, { path: unescapeHtml(addTask![1]) });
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
      assert.equal(attentionOf(after.body).split(`href="/tasks/${escapeHtml(taskId)}"`).length - 1, 1, "the new task is shown once");
      assert.ok(homeGroup(after.body, "Overdue tasks").includes(`href="/tasks/${escapeHtml(taskId)}"`));
      // Archiving its ancestor removes the descendant on the next GET /.
      await server.store.setArchived("engagement", engagement.id, true);
      const archived = await send(server.origin, { path: "/" });
      assert.ok(!attentionOf(archived.body).includes(`href="/tasks/${escapeHtml(taskId)}"`), "the descendant disappears");
      assert.equal(archived.body.split("Nothing needs attention.").length - 1, 1, "one sentence remains");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Home: the three summary tiles and the agenda they name
// ---------------------------------------------------------------------------

/**
 * The three summary tiles of a document, in document order: each tile's class,
 * its count and its destination (or null when it is inert). Read from the
 * `.stats` grid alone, so a count elsewhere on the page can never satisfy a
 * tile's expectation.
 */
function tilesOf(document: string): {
  readonly classes: string;
  readonly count: number;
  readonly href: string | null;
  readonly text: string;
}[] {
  const at = document.indexOf('<div class="stats">');
  assert.ok(at >= 0, "Home shows its three tiles");
  const grid = document.slice(at, document.indexOf('<div class="home-grid'));
  const starts = [...grid.matchAll(/<(a|span)\b[^>]*class="(stat [^"]*)"[^>]*>/g)];
  return starts.map((match, index) => {
    const open = match[0];
    const end = index + 1 < starts.length ? starts[index + 1].index! : grid.length;
    const content = grid.slice(match.index! + open.length, end);
    const href = /\shref="([^"]*)"/.exec(open);
    const count = /<strong[^>]*>(\d+)<\/strong>/.exec(content);
    assert.notEqual(count, null, "each tile carries its count");
    return {
      classes: unescapeHtml(match[2]),
      href: href === null ? null : unescapeHtml(href[1]),
      count: Number(count![1]),
      text: content,
    };
  });
}

/** The fragment a tile names, resolved to the id its target carries. */
function fragmentIdOf(href: string): string {
  assert.match(href, /^#[^/]+$/, "a tile names a fragment, never another page");
  return href.slice(1);
}

/**
 * The markup of the element carrying one id, from its own tag to its close: a
 * whole agenda group for a section id, or the one row for a row id.
 */
function targetOf(document: string, id: string): string {
  const at = document.indexOf(`id="${escapeHtml(id)}"`);
  assert.ok(at >= 0, `the document carries #${id}`);
  const start = document.lastIndexOf("<", at);
  const section = document.slice(start).startsWith("<section");
  const end = document.indexOf(section ? "</section>" : "</li>", at);
  return document.slice(start, end < 0 ? undefined : end);
}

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

      const tiles = tilesOf(document);
      assert.equal(tiles.length, 3, "three tiles, no more");
      assert.deepEqual(tiles.map((one) => one.classes.split(" ")[1]), [
        "stat-overdue",
        "stat-due",
        "stat-waiting",
      ], "Overdue, Due this week, Waiting");
      assert.deepEqual(tiles.map((one) => one.count), [1, 2, 1], "each tile counts its whole selection");
      assert.ok(tiles[0].text.includes("Renew"), "the overdue tile names its first task");
      assert.match(tiles[1].text, /1 due today/, "the due tile names its due-today subtotal");
      assert.ok(tiles[2].text.includes("Reply"), "the waiting tile names its first task");

      // Each fragment resolves to the group that actually holds the work.
      const overdueTarget = targetOf(document, fragmentIdOf(tiles[0].href!));
      assert.ok(overdueTarget.includes(`href="/tasks/${renew.id}"`), "Overdue lands on Renew");
      const dueTarget = targetOf(document, fragmentIdOf(tiles[1].href!));
      const dueIds = [...dueTarget.matchAll(/href="\/tasks\/([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(dueIds, [call.id, review.id], "Due this week lands on Call then Review");
      const waitingTarget = targetOf(document, fragmentIdOf(tiles[2].href!));
      assert.ok(waitingTarget.includes(`href="/tasks/${reply.id}"`), "Waiting lands on Reply");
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

      const tiles = tilesOf(document);
      assert.deepEqual(tiles.map((one) => one.count), [1, 0, 1], "the dated waiting task counts as overdue and as waiting");
      const overdueTarget = targetOf(document, fragmentIdOf(tiles[0].href!));
      assert.equal(overdueTarget.split(`href="/tasks/${waitingTask.id}"`).length - 1, 1, "one row under Overdue");
      // The waiting group is empty, so the tile names the row it is shown in.
      assert.equal(fragmentIdOf(tiles[2].href!), `home-row-${waitingTask.id}`, "the waiting tile names that row");
      assert.ok(targetOf(document, fragmentIdOf(tiles[2].href!)).includes(`href="/tasks/${waitingTask.id}"`));
      assert.equal(document.split(`href="/tasks/${waitingTask.id}"`).length - 1, 2, "once in the agenda and once in the journal");

      // The undated high task and the blocker keep their own linked rows.
      assert.ok(document.includes(`href="/tasks/${highTask.id}"`));
      assert.ok(document.includes(`href="/items/${blocker.id}"`));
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
      const tiles = tilesOf(document);
      assert.deepEqual(tiles.map((one) => one.count), [1, 3, 1], "one overdue, three due this week, one waiting");
      assert.match(tiles[1].text, /1 due today/, "one task falls due on the request day");
      assert.ok(tiles[0].text.includes("Renew"), "the overdue tile names its task");
      assert.ok(tiles[2].text.includes("Chase"), "the waiting tile names its task");

      // The two lead bands name their own compact calendar ranges.
      const overdueRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Overdue tasks"));
      assert.notEqual(overdueRange, null);
      assert.deepEqual(
        [...overdueRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-02", "2026-12-04"],
        "the overdue band covers the earliest late date through yesterday",
      );
      assert.ok(
        overdueRange![1].includes(
          '<time datetime="2026-12-02" title="Wed 2 Dec 2026">2 Dec</time>\u2013<time datetime="2026-12-04" title="Fri 4 Dec 2026">4 Dec</time>',
        ),
        "the overdue range reads compactly",
      );
      const soonRange = /<span class="range">([\s\S]*?)<\/span>/.exec(homeGroup(document, "Tasks due soon"));
      assert.notEqual(soonRange, null);
      assert.deepEqual(
        [...soonRange![1].matchAll(/datetime="([^"]+)"/g)].map((match) => match[1]),
        ["2026-12-05", "2026-12-12"],
        "the due-soon band covers today through today plus seven",
      );
      assert.deepEqual(
        linkedIds(homeGroup(document, "Tasks due soon"), "tasks"),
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
      assert.deepEqual(tilesOf(next).map((one) => one.count), [2, 2, 1], "the December 5 task has turned late");
      assert.deepEqual(
        linkedIds(homeGroup(next, "Overdue tasks"), "tasks"),
        [overdue.id, today.id],
        "the December 5 task now leads the overdue group",
      );
      assert.deepEqual(linkedIds(homeGroup(next, "Tasks due soon"), "tasks"), [later.id, last.id]);
      assert.ok(next.includes(`href="/tasks/${waiting.id}"`), "the waiting task keeps its row");
    } finally {
      await server.close();
    }
  });

  it("reads three inert zeros and one sentence in an empty workspace, and keeps every start in main", async () => {
    const server = await running({ now: clockAt("2026-12-05") });
    try {
      const document = (await send(server.origin, { path: "/" })).body;
      const tiles = tilesOf(document);
      assert.deepEqual(tiles.map((one) => one.count), [0, 0, 0], "three readable zeros");
      assert.deepEqual(tiles.map((one) => one.href), [null, null, null], "a zero tile is inert");
      for (const one of tiles) {
        assert.ok(!/<a\b/.test(one.text), "no zero tile carries a fragment");
        assert.ok(one.text.includes("stat-label"), "each zero tile is ordinary readable content");
      }
      assert.equal(document.split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(document.includes(">Task agenda</h2>"), "the agenda head stays");
      assert.ok(document.includes('href="/kanban"'), "Open board stays available");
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
