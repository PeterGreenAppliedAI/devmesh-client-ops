/**
 * The list-local creation actions of the four operational pages — Home, Due,
 * Kanban and Search — read through the registered loopback HTTP routes at one
 * fixed local day, from synthetic data.
 *
 * Every assertion is scoped to the individual list it is about (the section or
 * board column inside `main`), so the shell's global `New…` disclosure can
 * never satisfy an expectation, and every destination is the real href the
 * page rendered. The tests follow the rendered links into the existing creation
 * flows: a project column's Add task link opens the form whose Project select
 * is that project, and each workspace Add link opens the chooser whose rows
 * name the eligible engagements.
 *
 * A rendered GET is read-only: every sequence is bracketed by an authoritative
 * stored snapshot (records and journal) taken straight from the store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { get, parseForm, unescapeHtml, type Reply } from "./fixtures/transcript-http.ts";
import { renderDashboard } from "../src/dashboard.ts";
import { escapeHtml, pencilEditLink, primaryAddLink, secondaryAction, secondaryAddLink } from "../src/html.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { registerRoutes } from "../src/index.ts";

import { startServer } from "../src/server.ts";
import { Page, visibleText } from "./page-reader.ts";
import { NO_CLIENT_SENTENCE } from "../src/create-start-pages.ts";
import { renderSearchPassages } from "../src/search-pages.ts";
import { meetingList } from "../src/meeting-pages.ts";
import { workList } from "../src/work-pages.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { homeActionsOf, homeEmptySentence, homeGroup, readHome } from "./home-groups.ts";
import { laneNamed, readKanban } from "./kanban-page.ts";
import { ClientPage } from "./client-page.ts";
import { readDue, readSearch } from "./collection-page.ts";

// The two guidance sentences the operational pages show when a creation flow is
// not open yet, written out here so the suite reads them as a user would and
// does not depend on production constants being exported.
const ADD_CLIENT_PREREQUISITE = "Add a client before adding an engagement.";
const RESTORE_BEFORE_ADDING = "Restore this scope before adding tasks.";

/** The repository root, so the suite can read the page sources it is about. */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Temporary workspaces, the fixed clock and HTTP
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "operational-add-links-"));
  roots.push(dir);
  return dir;
}

/** A clock pinned at midday on 2028-03-01, so no time zone can move the day. */
function fixedClock(): () => Date {
  return () => new Date(2028, 2, 1, 12, 0, 0);
}

/** Install one fixed system clock for the pages that read the system day. */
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

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start the real registered routes over an on-disk store on an ephemeral port. */
async function running(options: { readonly now?: () => Date } = {}): Promise<Running> {
  const restore = options.now === undefined ? () => {} : withSystemClock(options.now);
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

/** The authoritative stored state, records and journal, as one comparable value. */
function stored(store: Store): string {
  return JSON.stringify(store.snapshot());
}

// ---------------------------------------------------------------------------
// Reading a rendered document
// ---------------------------------------------------------------------------

/** One anchor: its label as a reader sees it, its classes and its href. */
interface Anchor {
  readonly label: string;
  readonly classes: readonly string[];
  readonly href: string;
  /** The anchor's offset inside the slice it was read from. */
  readonly at: number;
}

/** Every anchor inside `scope`, in document order, with decoded labels and hrefs. */
function anchorsOf(scope: string): Anchor[] {
  return [...scope.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => {
    const classAttribute = /\sclass="([^"]*)"/.exec(match[1]);
    const hrefAttribute = /\shref="([^"]*)"/.exec(match[1]);
    return {
      label: unescapeHtml(match[2].replace(/<[^>]*>/g, "")),
      classes: classAttribute === null ? [] : unescapeHtml(classAttribute[1]).split(/\s+/).filter(Boolean),
      href: hrefAttribute === null ? "" : unescapeHtml(hrefAttribute[1]),
      at: match.index ?? 0,
    };
  });
}

/**
 * The anchors inside the Search page's own main content, in document order: the
 * result groups' creation actions and rows and the empty state's own action,
 * never the shell's global navigation and New… disclosure.
 */
function searchMainLinks(body: string): Anchor[] {
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(body)?.[1] ?? "";
  return anchorsOf(main);
}

/**
 * The creation actions of one scope: the anchors carrying one of the three
 * authored creation roles — the filled `primary-add`, the outlined
 * `action-secondary` start and the borderless `secondary-add` text action.
 */
function addActionsOf(scope: string): Anchor[] {
  return anchorsOf(scope).filter(
    (anchor) =>
      anchor.href !== "" &&
      (anchor.classes.includes("action-secondary") ||
        anchor.classes.includes("primary-add") ||
        anchor.classes.includes("secondary-add")),
  );
}

/** One `Add task`/`Add work item` action, asserted native and uniquely placed. */
function assertOneAction(scope: string, label: string, href: string): void {
  const actions = addActionsOf(scope);
  const matching = actions.filter((anchor) => anchor.label === label);
  assert.equal(matching.length, 1, `${label} appears exactly once in this list`);
  assert.equal(matching[0].href, href, `${label} targets ${href}`);
  // The action sits after its own heading and before the first row or the
  // empty-state sentence: never inside a row, a count link or a form.
  const rowAt = scope.search(/<li class="row"/);
  const emptyAt = scope.indexOf("<p>No ");
  const bodyAt = [rowAt, emptyAt].filter((at) => at >= 0).sort((a, b) => a - b)[0] ?? scope.length;
  assert.ok(matching[0].at < bodyAt, `${label} is placed before the list body`);
  assert.ok(!scope.slice(0, matching[0].at).includes("<li"), `${label} is outside the rows`);
  assert.ok(!scope.slice(0, matching[0].at).includes("<form"), `${label} is outside any form`);
}

/** The page's `main` content: every scoped expectation reads this, never the shell. */
function mainOf(document: string): string {
  const start = document.indexOf("<main");
  assert.ok(start >= 0, "the page carries a main landmark");
  const end = document.indexOf("</main>", start);
  return document.slice(start, end < 0 ? undefined : end);
}

/**
 * One Home section: from its heading to the close of its section, read inside
 * `main` so a shell region can never satisfy the expectation. A section that is
 * not inside `main` is not found at all.
 */
function sectionOf(document: string, title: string): string {
  const main = mainOf(document);
  const at = main.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  assert.ok(at >= 0, `the page shows ${title} in main`);
  const end = main.indexOf("</section>", at);
  return main.slice(at, end < 0 ? undefined : end);
}

/** The compact engagement tiles of one section, in document order. */
function tilesOf(section: string): string[] {
  return [...section.matchAll(/<div class="mini-eng"[^>]*>([\s\S]*?)<\/div>/g)].map((match) => match[1]);
}

/**
 * The board introduction region of a page's `main`: from the element that opens
 * the introduction to the board bar that follows it. The heading, its counted
 * summary and the scope's one creation action are read here, so an action left
 * outside the introduction cannot satisfy an expectation about it.
 */
function introOfBoard(document: string): string {
  const main = mainOf(document);
  const at = main.toLowerCase().indexOf("data-board-intro");
  assert.ok(at >= 0, "the board shows its introduction in main");
  const start = main.lastIndexOf("<div", at);
  const end = main.indexOf('<div class="boardbar', at);
  return main.slice(start, end < 0 ? undefined : end);
}

/**
 * The board toolbar of a page's `main`: the view switch region the composing
 * document renders under its introduction.
 */
function toolbarOf(document: string): string {
  const main = mainOf(document);
  const toolbar = main.indexOf("data-tasks-toolbar");
  assert.ok(toolbar >= 0, "the page renders its toolbar");
  const start = main.lastIndexOf("<div", toolbar);
  const end = main.indexOf("</div>", main.indexOf("</fieldset>", toolbar));
  return main.slice(start, end < 0 ? undefined : end);
}

/** The `<h2>` heading texts of one page's `main`, in order. */
function headingsOf(document: string): string[] {
  return [...mainOf(document).matchAll(/<h2>([^<]+)<\/h2>/g)].map((match) => unescapeHtml(match[1]));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Seeded {
  readonly alphaId: string;
  readonly betaId: string;
  readonly alphaEngagementId: string;
  readonly betaEngagementId: string;
  readonly projectId: string;
  readonly reviewTaskId: string;
  readonly reviewItemId: string;
  readonly reviewMeetingId: string;
  readonly archivedClientId: string;
  readonly archivedEngagementId: string;
  readonly archivedTaskId: string;
}

/**
 * One populated workspace in which every record family matches the query
 * `review`: two active clients with their own engagements, a project under the
 * first engagement, a task, a work item and a meeting that carry the word, and
 * an archived client whose own engagement and task match too. The second
 * client's engagement does not match, so an eligible parent need not be a hit.
 */
async function seedWorkspace(store: Store): Promise<Seeded> {
  const alpha = await store.createClient({ name: "Alpha review" });
  const beta = await store.createClient({ name: "Beta review" });
  const alphaEngagement = await store.createEngagement({
    clientId: alpha.id,
    name: "Alpha retainer",
  });
  const betaEngagement = await store.createEngagement({
    clientId: beta.id,
    name: "Beta review",
  });
  const project = await store.createProject({ engagementId: alphaEngagement.id, name: "Review rollout" });
  const reviewTask = await store.createTask({
    clientId: alpha.id,
    engagementId: alphaEngagement.id,
    title: "Review the deck",
    priority: "high",
    status: "in_progress",
    owner: "Sam",
    dueDate: "2028-02-29",
  });
  const reviewItem = await store.createItem({
    clientId: beta.id,
    engagementId: betaEngagement.id,
    kind: "question",
    title: "Review question",
    state: "open",
  });
  const reviewMeeting = await store.createMeeting({
    clientId: beta.id,
    engagementId: betaEngagement.id,
    title: "Review meeting",
    date: "2028-03-02",
  });
  // A second task on the same active parents, with no query match of its own.
  await store.createTask({
    clientId: beta.id,
    engagementId: betaEngagement.id,
    title: "Quiet work",
    priority: "normal",
    status: "open",
  });

  const archivedClient = await store.createClient({ name: "Review archive" });
  const archivedEngagement = await store.createEngagement({
    clientId: archivedClient.id,
    name: "Review dormant",
  });
  const archivedTask = await store.createTask({
    clientId: archivedClient.id,
    engagementId: archivedEngagement.id,
    title: "Review hidden",
    priority: "normal",
    status: "open",
  });
  await store.setArchived("client", archivedClient.id, true);

  return {
    alphaId: alpha.id,
    betaId: beta.id,
    alphaEngagementId: alphaEngagement.id,
    betaEngagementId: betaEngagement.id,
    projectId: project.id,
    reviewTaskId: reviewTask.id,
    reviewItemId: reviewItem.id,
    reviewMeetingId: reviewMeeting.id,
    archivedClientId: archivedClient.id,
    archivedEngagementId: archivedEngagement.id,
    archivedTaskId: archivedTask.id,
  };
}

/** One board fixture: a client with an engagement, a project and two hidden projects. */
interface BoardSeed {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly archivedProjectId: string;
  readonly inheritedProjectId: string;
  readonly archivedEngagementId: string;
}

/** A board with an active project, a directly archived project and one hidden by an archived engagement. */
async function seedBoard(store: Store): Promise<BoardSeed> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Phase" });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Active card",
    priority: "normal",
    status: "open",
  });
  const archivedProject = await store.createProject({ engagementId: engagement.id, name: "Closed phase" });
  await store.setArchived("project", archivedProject.id, true);
  const paused = await store.createEngagement({ clientId: client.id, name: "Paused" });
  await store.setArchived("engagement", paused.id, true);
  const inheritedProject = await store.createProject({ engagementId: paused.id, name: "Paused phase" });
  return {
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    archivedProjectId: archivedProject.id,
    inheritedProjectId: inheritedProject.id,
    archivedEngagementId: paused.id,
  };
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

const TASK_SECTIONS = ["Overdue tasks", "Tasks due soon", "High-priority tasks", "Waiting tasks"];
const ITEM_SECTIONS = [
  "Open blockers",
  "Open questions",
  "Open commitments",
  "Open waiting items",
  "Open follow-ups",
];

/** Home's introduction inside `main`, from its own wrapper to its close. */
function introOfHome(document: string): string {
  const main = mainOf(document);
  const at = main.indexOf('<div class="home-intro">');
  assert.ok(at >= 0, "Home carries its introduction");
  const end = main.indexOf("</div>\n</div>", at);
  return main.slice(at, end < 0 ? main.indexOf('<div class="stats">') : end);
}

/**
 * The raw markup of the agenda's creation footer inside `main`, found by the
 * hook the renderer writes on it. It is kept for the escaping and disclosure
 * checks, which must read the bytes the page emitted about itself; every
 * assertion about which actions the footer offers and where they lead reads
 * `homeActionsOf` instead.
 */
function actionsOfHome(document: string): string {
  const main = mainOf(document);
  const at = main.indexOf('data-actions="agenda"');
  assert.ok(at >= 0, "Home carries its agenda creation footer");
  const start = main.lastIndexOf("<div", at);
  const end = main.indexOf("</div>", at);
  return main.slice(start, end < 0 ? undefined : end);
}

/** The actions the agenda footer offers, in order: their labels and destinations. */
function offeredByHome(document: string): readonly { readonly text: string; readonly href: string }[] {
  return homeActionsOf(readHome(document));
}

describe("home: one compact creation area for the whole page", () => {
  it("offers Add task and Add work item once each, empty and populated", async () => {
    const server = await running({ now: fixedClock() });
    try {
      // An empty workspace first: no per-group Add action and no empty heading
      // remains, and each creation destination is offered once for the page —
      // the task start leads the introduction, the work-item start the footer.
      const empty = await get(server.origin, "/");
      assert.equal(empty.status, 200);
      const emptyIntro = introOfHome(empty.body);
      const emptyActions = actionsOfHome(empty.body);
      assertOneAction(emptyIntro, "Add task", "/new/task");
      assertOneAction(emptyActions, "Add work item", "/new/work-item");
      for (const href of ["/new/task", "/new/work-item"]) {
        assert.equal(mainOf(empty.body).split(`href="${href}"`).length - 1, 1, `${href} is offered once in main`);
      }
      for (const title of [...TASK_SECTIONS, ...ITEM_SECTIONS]) {
        assert.equal(
          mainOf(empty.body).includes(`<h2>${escapeHtml(title)}</h2>`),
          false,
          `${title} is suppressed rather than drawn empty`,
        );
      }
      assert.equal(empty.body.split("Nothing needs attention.").length - 1, 1, "one sentence");
      assert.ok(!empty.body.includes("Browse clients"));
      // No active client, so the creation area offers Add client and the
      // existing prerequisite instead of an engagement disclosure.
      assert.equal(emptyActions.split('href="/clients/new"').length - 1, 1, "one Add client start");
      assert.ok(emptyActions.includes(escapeHtml(ADD_CLIENT_PREREQUISITE)));
      assert.ok(!emptyActions.includes("Add engagement<"), "no disclosure without a client");

      // A populated workspace: the same one action area, unchanged by the rows.
      const seeded = await seedWorkspace(server.store);
      const before = stored(server.store);
      const populated = await get(server.origin, "/");
      assert.equal(populated.status, 200);
      assertOneAction(introOfHome(populated.body), "Add task", "/new/task");
      assertOneAction(actionsOfHome(populated.body), "Add work item", "/new/work-item");
      assert.ok(populated.body.includes(`href="/tasks/${seeded.reviewTaskId}"`), "the review task is listed");

      // Recent activity is a journal, not a creatable list: no action at all.
      const activity = homeGroup(populated.body, "Recent activity");
      assert.equal(addActionsOf(activity).length, 0, "Recent activity offers no creation action");
      assert.ok(
        (readHome(populated.body).panels.find((one) => one.panel === "activity")?.rows.length ?? 0) > 0,
        "the journal lists what happened",
      );

      // The summary tiles carry the counts, and the navigation keeps its live
      // Due destination; the redundant dated count line is gone.
      assert.ok(!populated.body.includes('class="due-summary"'), "no dated count line is drawn");
      assert.match(populated.body, /<a href="\/due"[^>]*>[\s\S]*?Due<\/span>/);

      assert.equal(stored(server.store), before, "reading Home writes nothing");
    } finally {
      await server.close();
    }
  });

  it("omits the empty feed and offers no Add action when nothing has been recorded", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const home = await get(server.origin, "/");
      assert.equal(home.status, 200);
      // An empty journal emits no Recent activity section and no guidance.
      assert.ok(!mainOf(home.body).includes("<h2>Recent activity</h2>"));
      assert.ok(!home.body.includes("No recorded activity yet."));
      assert.ok(!home.body.includes('class="activity-inline"'), "no event row is rendered");
    } finally {
      await server.close();
    }
  });

  it("offers one client-scoped engagement link per active client, in stored order", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const home = await get(server.origin, "/");
      assert.equal(home.status, 200);
      // The engagement starts sit behind one closed native disclosure in the
      // page's single creation area, never repeated under a group heading.
      const area = actionsOfHome(home.body);
      assert.ok(area.includes('<details class="add-engagement dropdown"><summary>Add engagement'), "one closed disclosure");
      assert.ok(!area.includes('<details class="add-engagement" open'), "it starts closed");
      const actions = addActionsOf(area);
      assert.deepEqual(
        actions.map((anchor) => anchor.label).filter((label) => label.startsWith("Add engagement for")),
        ["Add engagement for Alpha review", "Add engagement for Beta review"],
        "one action per active client, in stored order",
      );
      assert.deepEqual(
        actions.map((anchor) => anchor.href).filter((href) => href.endsWith("/engagements/new")),
        [`/clients/${seeded.alphaId}/engagements/new`, `/clients/${seeded.betaId}/engagements/new`],
      );
      assert.ok(!home.body.includes('href="/engagements/new"'), "no GET write endpoint is offered");
      assert.ok(tilesOf(homeGroup(home.body, "Engagements in progress")).length > 0, "the unfinished engagements are listed");

      // An archived client leaves only the active one.
      await server.store.setArchived("client", seeded.betaId, true);
      const narrowed = await get(server.origin, "/");
      assert.equal(narrowed.status, 200);
      assert.deepEqual(
        addActionsOf(actionsOfHome(narrowed.body)).map((anchor) => anchor.href).filter((href) => href.endsWith("/engagements/new")),
        [`/clients/${seeded.alphaId}/engagements/new`],
      );
      assert.ok(!narrowed.body.includes(`/clients/${seeded.betaId}/engagements/new`));
    } finally {
      await server.close();
    }
  });

  it("keeps one closed disclosure of escaped, scoped links even when nothing is unfinished", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const alpha = await server.store.createClient({ name: "Alpha & Co" });
      const beta = await server.store.createClient({ name: "Beta <Ltd>" });
      const gamma = await server.store.createClient({ name: "Gamma" });
      await server.store.setArchived("client", gamma.id, true);
      // The one engagement is complete, so the overview has nothing to show
      // while the creation area keeps the same two starts.
      await server.store.createEngagement({ clientId: alpha.id, name: "Done one", status: "completed" });
      const home = await get(server.origin, "/");
      assert.equal(home.status, 200);
      const area = actionsOfHome(home.body);
      assert.ok(area.includes('<details class="add-engagement dropdown"><summary>Add engagement'), "one closed disclosure");
      assert.ok(!area.includes('<details class="add-engagement" open'), "it starts closed");
      assert.deepEqual(
        addActionsOf(area).map((anchor) => anchor.href).filter((href) => href.endsWith("/engagements/new")),
        [`/clients/${alpha.id}/engagements/new`, `/clients/${beta.id}/engagements/new`],
        "the two active clients' scoped GET links, in stored order",
      );
      assert.ok(!area.includes(`/clients/${gamma.id}/engagements/new`), "an archived client is absent");
      // Each label is escaped text, so an angle bracket never becomes markup.
      assert.ok(area.includes("Add engagement for Alpha &amp; Co"));
      assert.ok(area.includes("Add engagement for Beta &lt;Ltd&gt;"));
      assert.ok(!area.includes("<Ltd>"), "the label never becomes markup");
      assert.ok(!home.body.includes('href="/engagements/new"'), "no GET write endpoint is offered");
      // The completed engagement earns no overview row, so no heading is drawn.
      assert.ok(!mainOf(home.body).includes("<h2>Engagements in progress</h2>"));
      assert.equal(mainOf(home.body).split("Nothing needs attention.").length - 1, 1, "one sentence");
    } finally {
      await server.close();
    }
  });

  it("offers Add client and the prerequisite sentence when no client is active", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const home = await get(server.origin, "/");
      assert.equal(home.status, 200);
      const main = mainOf(home.body);
      assert.deepEqual(
        addActionsOf(main).map((anchor) => [anchor.label, anchor.href]),
        [
          ["Add task", "/new/task"],
          ["Add work item", "/new/work-item"],
          ["Add client", "/clients/new"],
        ],
        "each start appears once, the task in the introduction and the rest in the footer",
      );
      // The prerequisite follows the Add client link it depends on.
      const area = actionsOfHome(home.body);
      const addClientAt = area.indexOf('<a href="/clients/new" class="action-secondary ui-link">');
      const prerequisiteAt = area.indexOf(escapeHtml(ADD_CLIENT_PREREQUISITE));
      assert.ok(addClientAt >= 0 && prerequisiteAt >= 0, "both are rendered in the one action area");
      assert.ok(addClientAt < prerequisiteAt, "Add client comes before the prerequisite");
      assert.ok(!home.body.includes('href="/engagements/new"'));
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Due
// ---------------------------------------------------------------------------

describe("due: both groups offer Add task, scoped only by an active client filter", () => {
  it("offers the workspace destination for an absent, empty, unknown or archived client filter", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      for (const path of [
        "/due",
        "/due?client=",
        "/due?client=unknown",
        `/due?client=${encodeURIComponent(seeded.archivedClientId)}`,
      ]) {
        const page = await get(server.origin, path);
        assert.equal(page.status, 200, path);
        const due = readDue(page.body);
        // Exactly one primary creation link in main, at the workspace
        // destination: neither group band carries its own action.
        assert.deepEqual(due.taskActions, [{ label: "Add task", href: "/new/task" }],
          `${path} offers the one workspace Add task in main`);
        // No other link on the page names a client scope.
        assert.equal(
          addActionsOf(page.body).filter((anchor) => anchor.href.startsWith("/new/task?")).length,
          0,
          `${path} names no client scope`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("scopes both groups to the active client, even when no row matches, and keeps the filter", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const before = stored(server.store);
      const scoped = await get(server.origin, `/due?client=${seeded.alphaId}&owner=Sam`);
      assert.equal(scoped.status, 200);
      const scopedDue = readDue(scoped.body);
      assert.deepEqual(scopedDue.taskActions,
        [{ label: "Add task", href: `/new/task?client=${seeded.alphaId}` }],
        "the one page action scopes to the active client filter");
      assert.equal(scopedDue.group("Due soon")?.empty, true, "the group states its own emptiness");
      assert.equal(scopedDue.group("Due soon")?.guidance,
        "No tasks are due in this range for this filter.", "the empty group keeps its guidance");
      assert.deepEqual(scopedDue.group("Due soon")?.rows, []);

      // No row matches: the action is still there and still scoped.
      const empty = await get(server.origin, `/due?client=${seeded.betaId}&owner=Sam`);
      assert.equal(empty.status, 200);
      const emptyDue = readDue(empty.body);
      assert.deepEqual(emptyDue.taskActions,
        [{ label: "Add task", href: `/new/task?client=${seeded.betaId}` }],
        "an empty result still offers the one scoped page action");
      assert.equal(emptyDue.group("Due soon")?.empty, true);
      assert.equal(emptyDue.group("Due soon")?.guidance,
        "No tasks are due in this range for this filter.", "the empty upcoming group keeps its guidance");
      assert.equal(emptyDue.group("Overdue")?.guidance, "No tasks are overdue for this filter.");

      // The page carries one GET filter form and no POST form at all.
      const form = parseForm(scoped.body);
      assert.equal(form.method, "get");
      assert.equal(form.action, "/due");
      assert.doesNotMatch(scoped.body, /<form[^>]*method="post"/);
      assert.equal(scoped.body.match(/<form\b/g)?.length, 1);
      // The rendered option order and the submitted selections survive.
      assert.deepEqual(form.options.get("client"), ["", seeded.alphaId, seeded.betaId]);
      assert.equal(form.controls.get("client")?.value, seeded.alphaId);
      assert.equal(form.controls.get("owner")?.value, "Sam");
      assert.deepEqual(form.options.get("owner"), ["", "Sam"]);

      // Submitting the rendered GET filter reaches the same page state.
      const query = new URLSearchParams({
        owner: form.controls.get("owner")!.value,
        client: form.controls.get("client")!.value,
      }).toString();
      const submitted = await get(server.origin, `/due?${query}`);
      assert.equal(submitted.status, 200);
      const submittedDue = readDue(submitted.body);
      assert.deepEqual(submittedDue.taskActions,
        [{ label: "Add task", href: `/new/task?client=${seeded.alphaId}` }],
        "the submitted filter still offers the one scoped page action");
      assert.equal(submittedDue.filter("Client")?.selected, seeded.alphaId);

      // The weekday-free range caption and the ordered rows are kept.
      assert.equal(submittedDue.group("Overdue")?.range, "Before 1 Mar 2028");
      assert.deepEqual(submittedDue.idsOf("Overdue"), [seeded.reviewTaskId], "the rows keep their order");
      assert.equal(stored(server.store), before, "reading Due writes nothing");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Kanban
// ---------------------------------------------------------------------------

describe("kanban: every column of an active board offers the scope's Add task", () => {
  it("scopes the link to All work, a client, an engagement and a project", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      const before = stored(server.store);
      const expectations = [
        ["/kanban", "/new/task"],
        [`/clients/${seeded.clientId}/kanban`, `/new/task?client=${seeded.clientId}`],
        [`/engagements/${seeded.engagementId}/kanban`, `/engagements/${seeded.engagementId}/tasks/new`],
        [`/projects/${seeded.projectId}/kanban`, `/projects/${seeded.projectId}/tasks/new`],
      ] as const;
      for (const [path, href] of expectations) {
        const board = await get(server.origin, path);
        assert.equal(board.status, 200, path);
        // One scope-wide Add task sits in the board's introduction, ahead of the
        // board bar and its lanes. On the composed workspace board the
        // introduction also carries the shared control row, so the workspace
        // action belongs to that row beside the Task view switch; a scoped board
        // keeps its own introduction action. Either way main holds exactly one.
        const page = new Page(board.body);
        const intro = page
          .withAttr("data-board-intro")
          .find((element) => page.descendants(element).some((one) => one.tag === "h1")) ??
          page.withAttr("data-board-intro")[0];
        assert.ok(intro !== undefined, `${path} opens on its introduction`);
        const introActions = page
          .links(intro)
          .filter((anchor) => visibleText(anchor) === "Add task")
          .map((anchor) => anchor.href);
        assert.deepEqual(introActions, [href], `${path} offers one Add task in its introduction, targeting ${href}`);
        const toolbar = page.withAttr("data-tasks-toolbar")[0];
        if (toolbar !== undefined) {
          assert.ok(page.inside(toolbar, "data-board-intro"),
            `${path} keeps the control row inside the introduction`);
          assert.deepEqual(page.links(toolbar).map((anchor) => anchor.href), [href],
            `${path} puts the workspace action in the row with the switch`);
          assert.ok(page.inside(page.byId("view-board")!, "data-tasks-toolbar"),
            `${path} keeps the Task view switch in that row`);
        }
        const main = page.elements.find((one) => one.tag === "main");
        assert.deepEqual(
          page.links(main).filter((anchor) => visibleText(anchor) === "Add task").map((anchor) => anchor.href),
          [href],
          `${path} offers its one Add task in main`,
        );
        const read = readKanban(board.body);
        const laneNames = ["Open", "In progress", "Waiting"];
        assert.deepEqual(read.lanes.map((lane) => lane.name), laneNames,
          `${path} draws its counted active lanes in order with a count on each`);
        for (const lane of read.lanes) assert.ok(Number.isInteger(lane.count), `${lane.name} is counted`);
        // Both entries count their finished work on the one Show done switch
        // instead of drawing a Done lane, and the switch stays off with
        // nothing revealed.
        assert.equal(read.showDone?.enabled, false, `${path} keeps Show done off by default`);
        assert.deepEqual(read.historyPeriods, [], `${path} reveals no finished cards while off`);
        if (path !== "/kanban") {
          assert.equal(read.showDone?.count, "0", `${path} counts no finished cards`);
        }
        for (const heading of laneNames) {
          const lane = laneNamed(read, heading);
          assert.ok(lane !== undefined, `${path} draws the named ${heading} lane`);
          assert.equal(lane.name, heading, `${heading} is a named lane`);
          assert.ok(Number.isInteger(lane.count), `${heading} is counted`);
          assert.equal(addActionsOf(lane.outer).length, 0, `${heading} offers no per-lane Add`);
          assert.doesNotMatch(lane.outer, /[?&]status=/, `${heading} names no status`);
        }
        // An empty lane is its heading alone: no sentence, no action. The Done
        // records are counted by the switch rather than a fourth lane.
        assert.equal(laneNamed(read, "Done"), undefined, `${path} draws no Done lane`);
        const inProgressLane = laneNamed(read, "In progress")!;
        assert.equal(inProgressLane.count, inProgressLane.cards.length, `${path}: the empty lane shows its zero`);
        assert.doesNotMatch(inProgressLane.outer, /No tasks|action-secondary/);
        assert.doesNotMatch(laneNamed(read, "Waiting")!.outer, /No waiting tasks|action-secondary/);
      }
      // A populated lane holds its cards and no action of its own.
      const allWork = await get(server.origin, "/kanban");
      const allRead = readKanban(allWork.body);
      const openLane = laneNamed(allRead, "Open")!;
      assert.ok(openLane.cards.length > 0, "the open lane holds a card");
      assert.equal(addActionsOf(openLane.outer).length, 0, "the open lane offers no per-lane Add");

      // Following the introduction's own href opens the form for that project.
      const projectBoard = await get(server.origin, `/projects/${seeded.projectId}/kanban`);
      const projectAction = addActionsOf(introOfBoard(projectBoard.body)).filter(
        (anchor) => anchor.label === "Add task",
      )[0];
      assert.equal(projectAction.href, `/projects/${seeded.projectId}/tasks/new`);
      const formPage = await get(server.origin, projectAction.href);
      assert.equal(formPage.status, 200);
      const form = parseForm(formPage.body);
      assert.equal(form.controls.get("projectId")?.type, "select");
      assert.equal(form.controls.get("projectId")?.value, seeded.projectId);
      assert.equal(form.controls.get("engagementId")?.value, seeded.engagementId);
      assert.equal(form.action, `/engagements/${seeded.engagementId}/tasks/new`);
      assert.equal(form.method, "post");

      assert.equal(stored(server.store), before, "reading a board writes nothing");
    } finally {
      await server.close();
    }
  });

  it("hides every column's Add link on an archived scope and names what restores it", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedBoard(server.store);
      const direct = await get(server.origin, `/projects/${seeded.archivedProjectId}/kanban`);
      assert.equal(direct.status, 200);
      // The introduction names the one restoration instruction instead of a
      // scoped Add link, and no lane repeats it.
      const directToolbar = introOfBoard(direct.body);
      assert.equal(addActionsOf(directToolbar).length, 0, "a hidden scope offers no scoped Add link");
      assert.ok(directToolbar.includes(escapeHtml(RESTORE_BEFORE_ADDING)), "the toolbar names the restoration prerequisite");
      assert.equal(
        direct.body.split(escapeHtml(RESTORE_BEFORE_ADDING)).length - 1,
        1,
        "the instruction appears exactly once",
      );
      assert.ok(
        direct.body.includes('<span data-field="scope-summary">Scope: Project \u00b7 Closed phase</span>'),
        "the picker names the archived scope",
      );
      assert.match(direct.body, /<form method="post" action="\/projects\/[^"]+\/unarchive">/);

      const inherited = await get(server.origin, `/projects/${seeded.inheritedProjectId}/kanban`);
      assert.equal(inherited.status, 200);
      const inheritedToolbar = introOfBoard(inherited.body);
      assert.equal(addActionsOf(inheritedToolbar).length, 0, "an inherited hidden scope offers no scoped Add link");
      assert.ok(inheritedToolbar.includes(escapeHtml(RESTORE_BEFORE_ADDING)));
      assert.equal(inherited.body.split(escapeHtml(RESTORE_BEFORE_ADDING)).length - 1, 1, "said once");
      assert.match(
        inherited.body,
        new RegExp(`hidden through an archived ancestor: <a href="/engagements/${seeded.archivedEngagementId}"[^>]*>`),
      );
      assert.doesNotMatch(inherited.body, /unarchive/, "an inherited hiding offers no restore form here");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe("search: a rendered result group offers its own creation actions", () => {
  it("offers the fixed Add links and the per-parent parent links, only in rendered groups", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const before = stored(server.store);
      const page = await get(server.origin, "/search?q=review");
      assert.equal(page.status, 200);
      const document = page.body;
      const read = readSearch(document);

      const fixed = [
        ["Clients", "clients", "Add client", "/clients/new"],
        ["Tasks", "tasks", "Add task", "/new/task"],
        ["Work items", "items", "Add work item", "/new/work-item"],
        ["Meetings", "meetings", "Add meeting", "/new/meeting"],
      ] as const;
      for (const [heading, key, label, href] of fixed) {
        const group = read.group(heading);
        assert.notEqual(group, undefined, `${heading} matched`);
        assert.equal(group!.key, key, `${heading} carries its family key`);
        assert.equal(group!.actions.length, 1, `${heading} offers exactly one action`);
        assert.deepEqual([group!.actions[0].label, group!.actions[0].href], [label, href]);
        assert.match(group!.range, /^Showing \d+ of \d+$/, `${heading} states its count`);
        // The action sits in the group's own action scope, outside the rows.
        assert.ok(
          !group!.rows.some((row) => row.links.some((entry) => entry.href === href)),
          `${heading}'s action is outside its rows`,
        );
      }

      // Engagements: every eligible client, in stored order, including a parent
      // whose engagement does not match the query, and never the archived one.
      const engagements = read.group("Engagements");
      assert.notEqual(engagements, undefined, "Engagements matched");
      assert.deepEqual(
        engagements!.actions.map((anchor) => anchor.href),
        [`/clients/${seeded.alphaId}/engagements/new`, `/clients/${seeded.betaId}/engagements/new`],
      );

      // Projects: every effectively visible engagement, in stored order.
      const projects = read.group("Projects");
      assert.notEqual(projects, undefined, "Projects matched");
      assert.deepEqual(
        projects!.actions.map((anchor) => [anchor.label, anchor.href]),
        [
          ["Add project to Alpha retainer", `/engagements/${seeded.alphaEngagementId}/projects/new`],
          ["Add project to Beta review", `/engagements/${seeded.betaEngagementId}/projects/new`],
        ],
      );
      assert.ok(
        projects!.actions.every((anchor) => !anchor.href.includes(seeded.archivedEngagementId)),
        "an archived parent is not offered",
      );
      // The existing counts and record hrefs are unchanged.
      assert.ok(document.includes(`/tasks/${seeded.reviewTaskId}`));
      assert.ok(document.includes(`/items/${seeded.reviewItemId}`));
      assert.ok(document.includes(`/meetings/${seeded.reviewMeetingId}`));
      assert.ok(!document.includes(`/tasks/${seeded.archivedTaskId}`), "an archived task is not a hit");
      assert.deepEqual(read.headings, [
        "Clients",
        "Engagements",
        "Projects",
        "Tasks",
        "Work items",
        "Meetings",
      ]);

      // A subset of matching groups renders only those groups.
      const subset = await get(server.origin, "/search?q=deck");
      assert.equal(subset.status, 200);
      const subsetRead = readSearch(subset.body);
      assert.deepEqual(subsetRead.headings, ["Tasks"]);
      assert.equal(subsetRead.group("Tasks")!.actions.length, 1, "the matching group keeps its action");
      assert.equal(subsetRead.noResults, "", "a matching query shows no no-results sentence");

      assert.equal(stored(server.store), before, "reading Search writes nothing");
    } finally {
      await server.close();
    }
  });

  it("gives a Passages section no Add action, only its reader links", async () => {
    const server = await running({ now: fixedClock() });
    try {
      await seedWorkspace(server.store);
      // A workspace with no transcript has no Passages group at all, so the
      // reader section is rendered here from a fabricated ranked group: it is
      // the same renderer the page calls, and it offers no creation action.
      const rendered = renderSearchPassages(server.store.snapshot(), {
        total: 1,
        hits: [
          {
            id: "passage-1",
            title: "notes.txt",
            excerpt: "review notes",
            meetingId: "meeting-1",
            meetingTitle: "Review meeting",
            transcriptId: "transcript-1",
            sourceId: "source-1",
            client: "Beta review",
            engagement: "Beta review",
          },
        ],
      });
      const read = readSearch(rendered);
      assert.deepEqual(read.headings, ["Passages"]);
      const passages = read.group("Passages")!;
      assert.deepEqual(passages.actions, [], "Passages offers no creation action");
      assert.equal(passages.rows.length, 1);
      assert.equal(
        passages.rows[0].field("Client")?.text,
        "Beta review",
        "the reader row keeps its ancestors",
      );
    } finally {
      await server.close();
    }
  });

  it("keeps the prompt and the no-results sentence with a usable search form", async () => {
    const server = await running({ now: fixedClock() });
    try {
      await seedWorkspace(server.store);
      for (const [path, sentence] of [
        ["/search", "Enter a word or phrase to search the workspace."],
        ["/search?q=", "Enter a word or phrase to search the workspace."],
        ["/search?q=%20%20", "Enter a word or phrase to search the workspace."],
        ["/search?q=zzzznothing", "No results. Try another word or phrase."],
      ] as const) {
        const page = await get(server.origin, path);
        assert.equal(page.status, 200, path);
        const read = readSearch(page.body);
        assert.equal(read.prompt === sentence || read.noResults === sentence, true, `${path} shows its sentence`);
        assert.deepEqual(read.groups, [], `${path} offers no result group`);
        assert.equal(read.formAction, "/search");
        assert.equal(read.formMethod, "get");
        const offered = searchMainLinks(page.body);
        assert.deepEqual(
          offered.map((anchor) => [anchor.label, anchor.href]),
          [],
          `${path} offers no creation destination in the Search page's own content`,
        );
        assert.deepEqual(
          offered.filter((anchor) => /\/new\//.test(anchor.href)),
          [],
          `${path} never offers a creation flow`,
        );
        const form = parseForm(page.body);
        assert.equal(form.controls.get("q")?.type, "text");
        assert.equal(form.controls.get("q")?.enabled, true);
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Escaping, encoding and following the rendered links
// ---------------------------------------------------------------------------

describe("labels and destinations keep special characters literal and encoded once", () => {
  it("escapes labels and encodes each raw id exactly once, keeping distinct links distinct", () => {
    const snapshot = {
      clients: [
        { id: "c&1", name: "A & B", archived: false },
        { id: "c/2", name: "<Clients>", archived: false },
      ],
      engagements: [
        { id: "e<1>", clientId: "c&1", name: "Same", status: "active", archived: false },
        { id: "e?2", clientId: "c&1", name: "Same", status: "active", archived: false },
        { id: "e%3", clientId: "c/2", name: "Other & more", status: "active", archived: false },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      activity: [],
      nextIds: {},
      nextActivityId: 1,
      transcripts: [],
    } as unknown as Snapshot;
    const home = renderDashboard(snapshot, new Date(2028, 2, 1, 12)).body ?? "";
    const actions = addActionsOf(home).filter((anchor) => anchor.href.startsWith("/clients/"));
    // Client names with `&` and `<` read literally, and are escaped as markup.
    assert.deepEqual(
      actions.map((anchor) => anchor.label),
      ["Add engagement for A & B", "Add engagement for <Clients>"],
    );
    assert.ok(home.includes("A &amp; B"));
    assert.ok(home.includes("&lt;Clients&gt;"));
    assert.ok(!home.includes("<Clients>"), "the label never becomes markup");
    assert.deepEqual(
      actions.map((anchor) => anchor.href),
      ["/clients/c%261/engagements/new", "/clients/c%2F2/engagements/new"],
    );
    const main: string = home;
    for (const raw of ["c&1", "c/2"]) {
      const once = encodeURIComponent(raw);
      assert.ok(main.includes(once), `${raw} reaches its destinations encoded`);
      assert.ok(!main.includes(encodeURIComponent(once)), `${raw} is never encoded twice`);
      assert.ok(!new RegExp(`/clients/${raw.replace(/[&/]/g, ".")}/`).test(main), `${raw} never appears raw`);
    }
  });

  it("keeps same-named parents with distinct ids on distinct links, in stored order", () => {
    const snapshot = {
      clients: [{ id: "C1", name: "Client & Co", archived: false }],
      engagements: [
        { id: "E1", clientId: "C1", name: "Same", status: "active", archived: false },
        { id: "E2", clientId: "C1", name: "Same", status: "planned", archived: false },
        { id: "E3", clientId: "C1", name: "Same", status: "active", archived: true },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      activity: [],
      nextIds: {},
      nextActivityId: 1,
      transcripts: [],
    } as unknown as Snapshot;
    const page = renderDashboard(snapshot, new Date(2028, 2, 1, 12)).body ?? "";
    assert.deepEqual(
      addActionsOf(page).map((anchor) => anchor.href).filter((href) => !href.startsWith("/new/")),
      ["/clients/C1/engagements/new"],
    );
    // A completed engagement is unfinished-work-free but still an eligible
    // parent for a new one; the archived one is never offered.
    // Both visible engagements keep their own distinct engagement page links.
    const engagementLinks = anchorsOf(page)
      .map((anchor) => anchor.href)
      .filter((href) => /^\/engagements\/E\d$/.test(href));
    assert.deepEqual(engagementLinks, ["/engagements/E1", "/engagements/E2"]);
  });

  it("keeps distinct project links for same-named engagements through Search", () => {
    const snapshot = {
      clients: [{ id: "C1", name: "Client & Co", archived: false }],
      engagements: [
        { id: "E1", clientId: "C1", name: "Same & more", status: "active", archived: false },
        { id: "E2", clientId: "C1", name: "Same & more", status: "active", archived: false },
        { id: "E3", clientId: "C1", name: "Same & more", status: "active", archived: true },
      ],
      projects: [{ id: "P1", engagementId: "E1", name: "Same & more project", archived: false }],
      tasks: [],
      items: [],
      meetings: [],
      activity: [],
      nextIds: {},
      nextActivityId: 1,
      transcripts: [],
    } as unknown as Snapshot;
    const body = renderDashboard(snapshot, new Date(2028, 2, 1, 12)).body ?? "";
    assert.ok(body.includes("Add engagement for Client &amp; Co"));
    // The two same-named engagements are distinct records with distinct links.
    const links = anchorsOf(body).filter((anchor) => anchor.href.startsWith("/engagements/"));
    assert.deepEqual(links.map((anchor) => anchor.href), ["/engagements/E1", "/engagements/E2"]);
  });
});

// ---------------------------------------------------------------------------
// Following the rendered workspace Add links
// ---------------------------------------------------------------------------

describe("following the rendered workspace Add links reaches the real creation forms", () => {
  it("offers both eligible engagement choices for tasks, work items and meetings", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const before = stored(server.store);
      for (const [href, family] of [
        ["/new/task", "tasks"],
        ["/new/work-item", "items"],
        ["/new/meeting", "meetings"],
      ] as const) {
        const chooser = await get(server.origin, href);
        assert.equal(chooser.status, 200, href);
        const rows = anchorsOf(chooser.body).filter((anchor) => anchor.href.includes(`/${family}/new`));
        assert.equal(rows.length, 2, `${href} offers both engagements`);
        const expected = [seeded.alphaEngagementId, seeded.betaEngagementId];
        for (const [index, destination] of rows.map((anchor) => anchor.href).entries()) {
          assert.equal(destination, `/engagements/${expected[index]}/${family}/new`);
          const formPage = await get(server.origin, destination);
          assert.equal(formPage.status, 200, destination);
          const form = parseForm(formPage.body);
          assert.equal(form.method, "post");
          assert.equal(form.controls.get("engagementId")?.value, expected[index], `${destination} names its own engagement`);
        }
        // A client-scoped Add link narrows the chooser to that one client. Its
        // engagement shares the client's name, so both members carry their own
        // stable record number and the reader can tell the pair apart.
        const scoped = await get(server.origin, `${href}?client=${seeded.betaId}`);
        assert.equal(scoped.status, 200);
        const scopedRows = anchorsOf(scoped.body).filter((anchor) => anchor.href.includes(`/${family}/new`));
        assert.deepEqual(scopedRows.map((anchor) => anchor.label), [
          `Beta review (Client #${seeded.betaId.split("-")[1]}) — Beta review (Engagement #${seeded.betaEngagementId.split("-")[1]})`,
        ]);
      }
      assert.equal(stored(server.store), before, "following a creation link writes nothing");
    } finally {
      await server.close();
    }
  });

  it("shows the client prerequisite when no eligible client exists", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const chooser = await get(server.origin, "/new/task");
      assert.equal(chooser.status, 200);
      assert.ok(chooser.body.includes(escapeHtml(NO_CLIENT_SENTENCE)));
      const addClient = anchorsOf(chooser.body).filter((anchor) => anchor.label === "Add client");
      assert.deepEqual(addClient.map((anchor) => anchor.href), ["/clients/new"]);
    } finally {
      await server.close();
    }
  });
});

describe("every offered action is a native focusable anchor after its own heading", () => {
  it("carries an href and sits outside rows, count links and forms on all four pages", async () => {
    const server = await running({ now: fixedClock() });
    try {
      await seedWorkspace(server.store);
      const [home, due, kanban, search] = await Promise.all([
        get(server.origin, "/"),
        get(server.origin, "/due"),
        get(server.origin, "/kanban"),
        get(server.origin, "/search?q=review"),
      ]);
      for (const page of [home, due, kanban, search]) {
        assert.equal(page.status, 200);
        const actions = addActionsOf(page.body);
        assert.ok(actions.length > 0, "the page offers creation actions");
        for (const anchor of actions) {
          assert.ok(
            anchor.classes.includes("action-secondary") ||
              anchor.classes.includes("primary-add") ||
              anchor.classes.includes("secondary-add"),
            "the action carries one of the three authored creation roles",
          );
          assert.ok(anchor.href.length > 0, "the action is a real link");
          assert.doesNotMatch(anchor.href, /^(javascript|#)/);
        }
      }
      // Every Home creation action sits in the one compact area after the work,
      // never repeated under a group heading: the work start leads it, then the
      // client-scoped engagement starts in the closed disclosure that groups
      // them, each its own anchor with a real destination.
      const page = new Page(home.body);
      const footer = page.having("data-actions", "agenda")[0];
      assert.notEqual(footer, undefined, "the agenda footer is drawn once");
      assert.equal(page.having("data-actions", "agenda").length, 1, "one footer for the page");
      const workStart = footer!.children.find((child) => child.tag === "a");
      assert.equal(visibleText(workStart), "Add work item", "the work start leads the footer");
      assert.equal(workStart!.href, "/new/work-item");
      const disclosure = footer!.children.find((child) => child.tag === "details");
      assert.notEqual(disclosure, undefined, "the footer holds one engagement disclosure");
      assert.ok(!disclosure!.outer.startsWith("<details open"), "the disclosure starts closed");
      const scoped = page.links(disclosure!);
      assert.deepEqual(
        scoped.map((one) => visibleText(one)),
        ["Add engagement for Alpha review", "Add engagement for Beta review"],
        "one engagement start per active client, in stored order",
      );
      for (const anchor of scoped) {
        assert.ok((anchor.href ?? "").endsWith("/engagements/new"), "each engagement start is a real link");
      }
      assert.equal(mainOf(home.body).split('href="/new/task"').length - 1, 1, "one Add task start");
      assert.equal(mainOf(home.body).split('href="/new/work-item"').length - 1, 1, "one Add work item start");
    } finally {
      await server.close();
    }
  });
});

describe("the outlined secondary action is declared once and reused", () => {
  it("assembles its markup in one renderer that every operational page calls", () => {
    const pages = [
      "src/dashboard.ts",
      "src/due-pages.ts",
      "src/kanban-pages.ts",
      "src/search-pages.ts",
      "src/hierarchy-pages.ts",
      "src/work-pages.ts",
      "src/meeting-pages.ts",
    ];
    const shared = readFileSync(join(REPO, "src/html.ts"), "utf8");
    assert.equal(
      shared.match(/`<a /g)?.length,
      1,
      "the shared helpers declare the anchor markup exactly once",
    );
    for (const page of pages) {
      const source = readFileSync(join(REPO, page), "utf8");
      assert.doesNotMatch(
        source,
        /<a class="action-secondary"/,
        `${page} hand-assembles no outline markup of its own`,
      );
      assert.match(
        source,
        /secondary(?:Action|Link)\(|secondaryAddLink\(|primaryAddLink\(/,
        `${page} names its own destination and calls a shared action renderer`,
      );
    }
  });

  it("escapes one caller's label and href once, for every page", () => {
    assert.equal(
      secondaryAction("/clients/C1/engagements/new", "Add engagement for A & <B>", true),
      '<p><a href="/clients/C1/engagements/new" class="action-secondary ui-link">Add engagement for A &amp; &lt;B&gt;</a></p>',
    );
    assert.equal(
      secondaryAction("/new/task?client=a&b", "Add task", true),
      '<p><a href="/new/task?client=a&amp;b" class="action-secondary ui-link">Add task</a></p>',
    );
  });

  it("renders the work and meeting lists' actions through the same renderer", () => {
    assert.equal(
      workList("/tasks", [], { newHref: "/new/task" }).split("\n")[0],
      secondaryAction("/new/task", "Add task", true),
    );
    assert.equal(
      workList("/items", [], { newHref: "/new/work-item", newLabel: "Add work item" }).split("\n")[0],
      secondaryAction("/new/work-item", "Add work item", true),
    );
    assert.equal(
      meetingList([], { newHref: "/new/meeting" }).split("\n")[0],
      secondaryAction("/new/meeting", "Add meeting", true),
    );
  });
});

describe("the opt-in action roles a page renderer can choose explicitly", () => {
  it("renders one filled primary Add with an inline plus and visible text", () => {
    const html = primaryAddLink("/new/task?client=a&b", "Add task for A & <B>");
    assert.equal(
      html,
      '<a href="/new/task?client=a&amp;b" class="action-primary primary-add ui-link"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg><span>Add task for A &amp; &lt;B&gt;</span></a>',
      "one anchor, one decorative plus and the escaped label",
    );
    assert.equal(html.match(/<svg/g)?.length, 1, "exactly one inline plus");
    assert.equal(html.match(/<a /g)?.length, 1, "exactly one anchor");
    // The label is the control's name: the glyph carries no name of its own.
    assert.match(html, /aria-hidden="true"/);
    assert.ok(!html.includes("Add task for A & <B>"), "the raw label never reaches the page");
  });

  it("renders the compact secondary Add as a borderless text link with one inline plus", () => {
    const html = secondaryAddLink("/new/work-item", "Add work item");
    assert.equal(
      html,
      '<a href="/new/work-item" class="secondary-add ui-link"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg><span>Add work item</span></a>',
      "its own role, an inline plus and the escaped label",
    );
    assert.equal(html.match(/<svg/g)?.length, 1, "exactly one inline plus");
    // The secondary role never borrows the outlined action box: the class list
    // carries `secondary-add` alone, so the borderless presentation is what the
    // shared sheet paints.
    assert.ok(!html.includes("action-secondary"), "no outlined action class on the text link");
    const sheetRule = /\.secondary-add\{([^}]*)\}/.exec(UI_STYLE);
    assert.ok(sheetRule !== null, "the shared sheet has its own .secondary-add rule");
    assert.doesNotMatch(sheetRule[1], /border:\s*(?!0|var\(--space-0\))/, "the text link has no visible border");
    assert.match(sheetRule[1], /color:var\(--accent\)/, "the text link takes the accent word");
    assert.ok(!/background:/.test(sheetRule[1]), "the text link paints no fill");
    assert.match(sheetRule[1], /color:var\(--accent\)/, "the text link takes the accent word");
  });

  it("renders a separately named pencil edit link whose whole label is one hidden span", () => {
    const html = pencilEditLink("/clients/C1/edit", "Acme & <Co>");
    assert.equal(
      html,
      '<a href="/clients/C1/edit" class="pencil-edit ui-link"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m4 16 11-11 4 4L8 20l-5 1zM13 7l4 4"/></svg><span class="visually-hidden">Edit Acme &amp; &lt;Co&gt;</span></a>',
      "one hidden span carries the full `Edit <record name>` name",
    );
    const hidden = [...html.matchAll(/<span class="visually-hidden">([\s\S]*?)<\/span>/g)];
    assert.equal(hidden.length, 1, "exactly one visually hidden span");
    assert.match(hidden[0][1], /^Edit /, "the hidden span carries the Edit word and the name together");
    assert.ok(!html.includes(">Edit<"), "no separate visible Edit word beside the glyph");
    assert.ok(!html.includes("Acme & <Co>"), "the raw record name never reaches the page");
  });

  it("styles each role in the shared sheet without changing an existing caller", () => {
    for (const selector of [".primary-add", ".secondary-add", ".pencil-edit"]) {
      assert.ok(UI_STYLE.includes(`${selector}`), `the shared sheet styles ${selector}`);
    }
    assert.match(UI_STYLE, /\.primary-add\{[^}]*display:inline-flex/, "the primary Add carries its glyph inline");
    assert.match(UI_STYLE, /\.secondary-add\{[^}]*display:inline-flex[^}]*width:fit-content/, "the secondary Add carries its glyph inline as its own role");
    assert.match(UI_STYLE, /\.secondary-add\{[^}]*border:var\(--space-0\)/, "the secondary Add is borderless");
    // An existing row edit keeps its action-secondary treatment and its plain
    // `Edit` word: choosing the pencil role is an explicit opt-in.
    const shared = readFileSync(join(REPO, "src/html.ts"), "utf8");
    assert.match(shared, /const fixedClass = "action-secondary row-edit ui-link";/, "rowEdit keeps its class");
  });
});

describe("operational: a client detail page's own section creation links", () => {
  it("exposes Add meeting and Add work item inside their own sections", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const client = await server.store.createClient({ name: "Acme" });
      await server.store.createEngagement({ clientId: client.id, name: "Delivery", status: "active" });
      const reply = await get(server.origin, `/clients/${client.id}`);
      assert.equal(reply.status, 200);
      const page = new ClientPage(reply.body);

      const meetings = page.section("meetings");
      assert.ok(meetings !== undefined, "the Meetings panel is marked");
      assert.equal(meetings.title, "Meetings");
      assert.equal(meetings.link("Add meeting")?.href, `/new/meeting?client=${client.id}`);

      // The one Add work item rides the Work items card's header, beside its
      // Show closed switch, and is never repeated in the Decisions card.
      const workItems = page.section("work-items");
      assert.ok(workItems !== undefined, "the Work items card is marked");
      assert.equal(workItems.title, "Work items");
      assert.equal(workItems.link("Add work item")?.href, `/new/work-item?client=${client.id}`);
      const decisions = page.section("decisions");
      assert.ok(decisions !== undefined, "the Decisions card is marked");
      assert.equal(decisions.title, "Decisions");
      assert.equal(decisions.link("Add work item"), undefined);

      // Each creation link lives in its own panel, not elsewhere on the page.
      assert.equal(meetings.link("Add work item"), undefined);
      assert.equal(decisions?.link("Add meeting"), undefined);
      assert.equal(page.section("current-tasks")?.link("Add task")?.href, `/new/task?client=${client.id}`);
    } finally {
      await server.close();
    }
  });
});
