/**
 * The three workspace collection lists: `/tasks`, `/items` and `/meetings`,
 * served through fixed dispatch by `registerRoutes`, exercised over real
 * loopback HTTP against a temporary on-disk store.
 *
 * Every assertion reads the served document inside `main`: the single h1, the
 * one primary Add action, the empty sentence or one semantic table in a named,
 * focusable scroll region, and each row's five cells in selector order. Sorts,
 * the effective default and its sole `aria-sort` header, the attention badges,
 * the missing-value marks, id encoding and escaping are checked from the HTML.
 * The read-only boundary is checked with a counted store and counted clock, and
 * archiving a project on the running server is followed by reloading the lists.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import {
  appRoutes,
  startServer,
  type RouteRequest,
  type Routes,
  type StartedServer,
} from "../src/server.ts";
import { renderWorkspaceListPage } from "../src/workspace-list-pages.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { escapeHtml } from "../src/html.ts";
import { readCollection, type CollectionObservation } from "./collection-page.ts";
import {
  browserStyles,
  computedContrast,
  computedStyle,
  focusedStyle,
  hoverStyle,
  isPaintedColor,
  livePresentation,
  observePair,
  presentationsDistinct,
  recognisableAction,
  visitedPresentation,
  type BrowserPage,
  type PageOptions,
} from "./browser-styles.ts";
import type { Locator } from "playwright-core";
import { readKanban } from "./kanban-page.ts";
import { Page, attrOf, controlledPanels, readRadioGroup, spokenText, visibleText } from "./page-reader.ts";
import { unescapeHtml } from "./fixtures/transcript-http.ts";
import { cascadeStyle } from "./stylesheet.ts";

/** The file-scoped lazy Chromium fixture this suite shares. */
const browserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-list-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * Send one request over loopback HTTP with the canonical Host header and, for a
 * POST, the matching Origin and the url-encoded form content type.
 */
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

/** A store wrapper that counts snapshot reads and every mutation call. */
const MUTATIONS = new Set([
  "createClient",
  "createEngagement",
  "createProject",
  "createTask",
  "createItem",
  "createMeeting",
  "updateClient",
  "updateEngagement",
  "updateProject",
  "updateTask",
  "updateItem",
  "updateMeeting",
  "setArchived",
  "moveTask",
]);

function countedStore(store: Store): {
  readonly store: Store;
  snapshots(): number;
  mutations(): number;
} {
  let snapshots = 0;
  let mutations = 0;
  const proxy = new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "snapshot") {
        return (...args: unknown[]) => {
          snapshots += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (typeof property === "string" && MUTATIONS.has(property)) {
        return (...args: unknown[]) => {
          mutations += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  }) as Store;
  return { store: proxy, snapshots: () => snapshots, mutations: () => mutations };
}

/** One mutable, counted local clock. */
function countedClock(start: Date): {
  clock: () => Date;
  calls: () => number;
  set: (next: Date) => void;
} {
  let now = start;
  let calls = 0;
  return {
    clock: () => {
      calls += 1;
      return now;
    },
    calls: () => calls,
    set: (next: Date) => {
      now = next;
    },
  };
}

const NOW = new Date(2028, 1, 28, 12, 0, 0);

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly counted: ReturnType<typeof countedStore>;
  readonly ticks: ReturnType<typeof countedClock>;
  close(): Promise<void>;
}

/**
 * Start the production table. With `fixedClock` the Home, Due and workspace
 * list handlers all read the same injected, counted clock; without it the
 * unmodified `registerRoutes(store)` is used, exactly as production does.
 */
async function running(
  directory = tempDir(),
  options: { fixedClock?: boolean; store?: Store } = {},
): Promise<Running> {
  const store = options.store ?? (await openStore(directory));
  const counted = countedStore(store);
  const ticks = countedClock(NOW);
  let server: StartedServer;
  try {
    server = await startServer({
      store: counted.store,
      port: 0,
      routes:
        options.fixedClock === true
          ? { ...registerRoutes(counted.store), ...appRoutes(counted.store, { now: ticks.clock }) }
          : registerRoutes(counted.store),
    });
  } catch (error) {
    if (options.store === undefined) await store.close();
    throw error;
  }
  return {
    origin: server.origin,
    store,
    counted,
    ticks,
    async close() {
      await server.close();
      if (options.store === undefined) await store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading the rendered document
// ---------------------------------------------------------------------------

function mainOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark closes");
  return body.slice(start, end);
}

/** Every visible h1 in the document, as plain text. */
function headingsOf(body: string): string[] {
  return [...body.matchAll(/<h1>([\s\S]*?)<\/h1>/g)].map((m) => textOf(m[1]));
}

/** The markup between the single h1 and the end of main. */
function afterTitle(main: string): string {
  const at = main.indexOf("</h1>");
  assert.ok(at >= 0, "the page has its title");
  return main.slice(at + "</h1>".length).trimStart();
}

/** A fragment's visible text: tags removed once, entities unescaped twice-safe. */
function textOf(fragment: string): string {
  return unescapeHtml(fragment.replace(/<[^>]*>/g, ""));
}

/**
 * The detail destinations one table's rows link, in document order: every
 * anchor inside a row whose destination names that family's detail route.
 * A row must link exactly one such record, so a missing or extra detail link
 * fails here rather than being hidden behind the row's first anchor.
 */
function rowHrefs(main: string, family: "tasks" | "items" | "meetings"): string[] {
  const collection = readCollection(main, family);
  return [...collection.rows, ...collection.historyPeriods.flatMap((period) => period.rows)].map((row) => {
    const details = row.links.filter((link) => link.href.startsWith(`/${family}/`));
    assert.equal(details.length, 1, `${family} row ${row.id} links exactly one record of its own family`);
    return details[0].href;
  });
}

/**
 * The badges in a fragment: the visible words and the semantic tone a person
 * meets, read through the page reader's own `data-tone` hook rather than a class.
 */
function badgesOf(fragment: string): { label: string; tone: string }[] {
  const page = new Page(fragment);
  return page.withAttr("data-tone").map((element) => ({
    label: visibleText(element),
    tone: attrOf(element, "data-tone"),
  }));
}

/** The missing-value marks in a fragment, with their accessible names. */
function marksOf(fragment: string): string[] {
  return [...fragment.matchAll(/<span role="img" aria-label="([^"]*)">([^<]*)<\/span>/g)].map(
    (m) => `${m[1]}:${m[2]}`,
  );
}


/**
 * The Tasks List's own sorting group, read from the served document: the three
 * field choices in order with their destinations and which one is current, and
 * the separate direction picker's word, state and two absolute choices.
 */
function tasksSortGroupOf(body: string): {
  readonly label: string;
  readonly fields: readonly { readonly label: string; readonly href: string; readonly current: boolean }[];
  readonly direction: {
    readonly word: string;
    readonly open: boolean;
    readonly options: readonly { readonly label: string; readonly href: string }[];
    readonly direction: string;
  };
} {
  const page = new Page(body);
  const group = page.withAttr("data-sort-group")[0];
  assert.ok(group !== undefined, "the Tasks list draws one labelled sorting group");
  const labelEl = page.descendants(group).find((one) => attrOf(one, "id") === attrOf(group, "aria-labelledby"));
  const picker = page.within(group, "data-direction-picker")[0];
  assert.ok(picker !== undefined, "the group draws one direction picker");
  const wordEl = page.within(picker, "data-direction-value")[0];
  const selectedOptions = page.within(picker, "data-direction-option")
    .filter((one) => attrOf(one, "data-selected") === "true");
  return {
    label: visibleText(labelEl),
    fields: page.within(group, "data-sort-field").map((anchor) => ({
      label: visibleText(anchor),
      href: anchor.href ?? "",
      current: attrOf(anchor, "aria-current") === "true",
    })),
    direction: {
      word: visibleText(wordEl),
      open: picker.attrs.some((entry) => entry.name === "open"),
      options: page.within(picker, "data-direction-option").map((anchor) => ({
        label: visibleText(anchor),
        href: anchor.href ?? "",
      })),
      direction: attrOf(picker, "data-sort-direction"),
    },
  };
}

// ---------------------------------------------------------------------------
// Seeding helpers
// ---------------------------------------------------------------------------

async function seedClient(store: Store, name: string): Promise<{ clientId: string; engagementId: string }> {
  const client = await store.createClient({ name });
  const engagement = await store.createEngagement({ clientId: client.id, name: `${name} work` });
  return { clientId: client.id, engagementId: engagement.id };
}

// ---------------------------------------------------------------------------
// The three bare indices
// ---------------------------------------------------------------------------

const INDICES = [
  { family: "tasks", path: "/tasks", title: "Tasks", add: "Add task", href: "/new/task", empty: "No tasks in this workspace yet." },
  { family: "items", path: "/items", title: "Work items", add: "Add work item", href: "/new/work-item", empty: "No work items" },
  { family: "meetings", path: "/meetings", title: "Meetings", add: "Add meeting", href: "/new/meeting", empty: "No meetings in this workspace yet." },
] as const;

describe("workspace lists: the empty production indices", () => {
  it("serves each bare path through registerRoutes with one h1, one Add link and its empty sentence", async () => {
    const app = await running(undefined, {});
    try {
      for (const index of INDICES) {
        const reply = await send(app.origin, { path: index.path });
        assert.equal(reply.status, 200, `${index.path}: ${reply.body}`);
        assert.match(String(reply.headers["content-type"]), /^text\/html; charset=utf-8/);
        assert.match(String(reply.headers["content-security-policy"]), /default-src 'none'/);
        assert.deepEqual(headingsOf(reply.body), [index.title], `${index.path} has exactly one h1`);
        const collection = readCollection(reply.body, index.family);
        assert.deepEqual(collection.add, { label: index.add, href: index.href },
          `${index.path} offers its one Add action in main`);
        assert.equal(collection.empty, true, `${index.path} states its empty sentence`);
        assert.equal(collection.guidance, index.empty, `${index.path} says ${index.empty}`);
        assert.deepEqual(collection.rows, [], `${index.path} renders no empty row`);
        assert.equal(collection.table, undefined, `${index.path} renders no empty table`);
        assert.match(mainOf(reply.body), new RegExp(`<a href="${index.href}" class="action-primary primary-add ui-link"`),
          `${index.path} offers its Add action in main`);
        const actions = collection.page
          .links(collection.page.elements.find((one) => one.tag === "main"))
          .filter((anchor) => spokenText(anchor) === index.add);
        assert.equal(actions.length, 1, `${index.path} offers exactly one ${index.add} action`);
        assert.ok(!/<script/i.test(reply.body), "the page carries no client script");
        const followed = await send(app.origin, { path: index.href });
        assert.equal(followed.status, 200, `${index.href} serves the chooser`);
        assert.match(followed.body, new RegExp(`<h1>${index.add}</h1>`));
      }
    } finally {
      await app.close();
    }
  });
});

describe("workspace lists: the empty Tasks list example", () => {
  it("appends one example card after the empty sentence at /tasks and /tasks?sort=title", async () => {
    const app = await running(undefined, {});
    try {
      const before = app.store.snapshot();
      for (const path of ["/tasks", "/tasks?sort=title"]) {
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, `${path}: ${reply.body}`);
        const collection = readCollection(reply.body, "tasks");
        assert.equal(collection.guidance, "No tasks in this workspace yet.", `${path} keeps the empty sentence`);
        assert.deepEqual(collection.rows, [], `${path} draws no stored row`);
        assert.equal(collection.table, undefined, `${path} draws no table`);
        const page = new Page(reply.body);
        const main = page.elements.find((one) => one.tag === "main")!;
        const examples = page.withAttr("data-task-example");
        assert.equal(examples.length, 1, `${path} appends exactly one example`);
        const example = examples[0]!;
        assert.equal(example.tag, "article", `${path} marks the example as one labelled article`);
        assert.equal(attrOf(example, "aria-labelledby"), "task-example-title task-example-badge",
          `${path} labels the example by its title and badge`);
        const empty = page.having("data-collection-empty", "tasks")[0];
        assert.ok(empty !== undefined, `${path} keeps its own empty paragraph`);
        assert.equal(visibleText(empty), "No tasks in this workspace yet.", `${path} keeps the empty text`);
        const panel = page.having("data-panel", "task-list")[0];
        assert.ok(panel !== undefined, `${path} draws its List panel`);
        const children = panel!.children;
        assert.equal(children.indexOf(example), children.indexOf(empty) + 1,
          `${path} places the example immediately after the empty sentence`);
        assert.equal(visibleText(page.first(example, "data-task-example-title")), "Prepare the quarterly review",
          `${path} titles the example`);
        assert.equal(page.first(example, "data-task-example-title")!.tag, "h2",
          `${path} gives the example an accessible task heading`);
        assert.equal(visibleText(page.first(example, "data-task-example-badge")), "Example task",
          `${path} badges the example`);
        assert.equal(
          visibleText(page.first(example, "data-task-example-description")),
          "Summarise renewals and next quarter\u2019s priorities for Monday\u2019s client meeting.",
          `${path} describes the example separately from its notes`,
        );
        const notes = page.first(example, "data-task-example-notes")!;
        assert.ok(notes !== undefined, `${path} gives the example a subordinate Notes section`);
        const heading = page.byId(attrOf(notes, "aria-labelledby"));
        assert.ok(heading !== undefined && page.inside(heading, "data-task-example-notes"),
          `${path} labels the Notes section by its own heading inside it`);
        assert.equal(heading!.tag, "h3", `${path} gives Notes a subordinate heading`);
        assert.equal(page.within(heading, "data-task-example-note-count").length, 1,
          `${path} carries the count in the Notes heading`);
        assert.equal(visibleText(heading).replace(/\s*3\s*$/, "").trim(), "Notes", `${path} words the Notes heading`);
        assert.equal(visibleText(page.first(notes, "data-task-example-note-count")), "3",
          `${path} counts the three example notes`);
        assert.equal(visibleText(page.first(notes, "data-task-example-note-order")), "Newest first",
          `${path} words the example's order label`);
        const order = page.first(notes, "data-task-example-note-order")!;
        assert.equal(page.descendants(order).filter((one) => one.tag === "svg" && attrOf(one, "aria-hidden") === "true").length, 1,
          `${path} draws one decorative descending-order glyph beside the label`);
        const entries = page.within(notes, "data-task-example-note-entry");
        assert.equal(entries.length, 3, `${path} draws the three example notes`);
        assert.deepEqual(
          entries.map((entry) => {
            const stamp = page.first(entry, "data-task-example-note-time")!;
            return {
              datetime: attrOf(stamp, "datetime"),
              day: visibleText(page.first(entry, "data-task-example-note-date")),
              clock: visibleText(page.first(entry, "data-task-example-note-clock")),
              text: visibleText(page.first(entry, "data-task-example-note-text")),
            };
          }),
          [
            {
              datetime: "2026-12-20T14:35",
              day: "20 Dec 2026",
              clock: "14:35",
              text: "Sent the revised slides to the client. They asked to cover renewals first on Monday.",
            },
            {
              datetime: "2026-12-20T10:15",
              day: "20 Dec 2026",
              clock: "10:15",
              text: "Finance confirmed two renewals moved to January. Updated the forecast slide.",
            },
            {
              datetime: "2026-12-18T16:40",
              day: "18 Dec 2026",
              clock: "16:40",
              text: "Drafted the agenda and asked finance for the final renewal figures.",
            },
          ],
          `${path} reads the three dated notes newest first with their own timestamps`,
        );
        assert.equal(page.within(example, "form").length, 0, `${path} keeps the example's controls outside any form`);
        const label = page.descendants(notes).find((one) => one.tag === "label" && visibleText(one) === "New note");
        assert.ok(label !== undefined, `${path} labels the example's note field New note`);
        const field = page.first(notes, "data-task-example-note-input")!;
        assert.equal(field.tag, "textarea", `${path} offers a multiline note field`);
        assert.equal(attrOf(field, "id"), attrOf(label!, "for"), `${path} associates the New note label with the field`);
        assert.equal(attrOf(field, "rows"), "2", `${path} offers a two-row field`);
        assert.equal(attrOf(field, "placeholder"), "Write a note about this task\u2026", `${path} keeps the approved placeholder`);
        assert.equal(field.attrs.some((entry) => entry.name === "disabled"), true, `${path} disables the example field`);
        const button = page.first(notes, "data-task-example-note-button")!;
        assert.equal(button.tag, "button", `${path} offers a real button`);
        assert.equal(attrOf(button, "type"), "button", `${path} keeps the button away from submission`);
        assert.equal(button.attrs.some((entry) => entry.name === "disabled"), true, `${path} disables the button`);
        assert.equal(visibleText(button), "Add note", `${path} words the button Add note`);
        assert.equal(
          page.descendants(button).filter((one) => one.tag === "svg" && attrOf(one, "aria-hidden") === "true").length,
          1,
          `${path} draws the plus glyph in the button`,
        );
        assert.ok(!/action=|method=|formaction|name="text"/i.test(notes.outer),
          `${path} gives the preview no submission destination or stored field`);
        const exampleLinks = page.links(example);
        assert.deepEqual(exampleLinks, [], `${path} links the example to no record`);
        assert.equal(page.within(example, "data-record-id").length, 0, `${path} gives the example no record id`);
        assert.ok(!/\/tasks\/[^"\s]+/.test(example.outer), `${path} fabricates no task destination`);
        const after = app.store.snapshot();
        assert.deepEqual(after, before, `${path} leaves the workspace store untouched`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A populated workspace
// ---------------------------------------------------------------------------

describe("workspace lists: the table, its rows and their links", () => {
  it("renders five columns, one row per record in selector order, and working links", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "A & B");
      const b = await seedClient(app.store, "Beta");
      const task = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Draft <v2>",
        status: "in_progress",
        owner: "Sam",
        dueDate: "2028-02-29",
      });
      const item = await app.store.createItem({
        clientId: a.clientId,
        engagementId: a.engagementId,
        kind: "follow_up",
        title: "Chase <it>",
        state: "closed",
      });
      const meeting = await app.store.createMeeting({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Kick <off>",
        date: "2028-02-29",
      });
      const second = await app.store.createTask({
        clientId: b.clientId,
        engagementId: b.engagementId,
        title: "Later",
        dueDate: "2028-03-20",
      });

      const tasks = await send(app.origin, { path: "/tasks" });
      assert.equal(tasks.status, 200);
      const taskMain = mainOf(tasks.body);
      assert.deepEqual(headingsOf(tasks.body), ["Tasks"]);
      const taskList = readCollection(tasks.body, "tasks");
      assert.deepEqual(taskList.columns.map((column) => column.label),
        ["Title", "Status", "Owner", "Due date", "Client"]);
      assert.deepEqual(taskList.ids, [task.id, second.id], "rows are in selector order, earliest due first");
      const draft = taskList.row(task.id)!;
      assert.equal(taskList.cellsOf(draft).length, 5, "every task row has five cells");
      assert.deepEqual(
        taskList.cellsOf(draft).map((cell) => [cell.column, cell.text]),
        [
          ["Title", "Draft <v2>"],
          ["Status", "In progress"],
          ["Owner", "Sam"],
          ["Due date", "Tue 29 Feb 2028 Due soon"],
          ["Client", "A & B"],
        ],
        "each cell reads its own words under its own header",
      );
      assert.equal(draft.date, "Tue 29 Feb 2028");
      assert.equal(draft.datetime, "2028-02-29", "the date's stored day is the row's own");
      assert.match(taskMain, /<time datetime="2028-02-29">Tue 29 Feb 2028<\/time>/);
      assert.ok(!taskMain.includes("Draft <v2>"), "the title's markup characters are escaped");
      assert.ok(taskMain.includes("Draft &lt;v2&gt;"));
      assert.deepEqual({ label: draft.title, href: draft.href }, { label: "Draft <v2>", href: `/tasks/${task.id}` });
      assert.deepEqual(taskList.cellsOf(draft)[4].links, [{ label: "A & B", href: `/clients/${a.clientId}` }]);
      assert.deepEqual(draft.field("Status")!.text, "In progress", "the status badge reads as its wording");

      const detail = await send(app.origin, { path: draft.href });
      assert.equal(detail.status, 200, "the task title opens its record");
      assert.match(detail.body, /Draft &lt;v2&gt;/);
      const clientPage = await send(app.origin, { path: taskList.cellsOf(draft)[4].links[0].href });
      assert.equal(clientPage.status, 200, "the client name opens the client");
      assert.match(clientPage.body, /A &amp; B/);

      // The stored item is closed, so the list hides it behind the remembered
      // Show closed switch and states the open-empty sentence instead.
      const hidden = await send(app.origin, { path: "/items" });
      assert.equal(hidden.status, 200);
      assert.deepEqual(headingsOf(hidden.body), ["Work items"]);
      const hiddenList = readCollection(hidden.body, "items");
      assert.equal(hiddenList.guidance, "No open work items.");
      assert.deepEqual(hiddenList.ids, [], "a closed item is hidden while Show closed is off");
      const preference = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        form: { kind: "closed", value: "1", returnTo: "/items", sort: "title" },
      });
      assert.equal(preference.status, 303, "the switch stores the remembered choice");
      const setCookie = preference.headers["set-cookie"];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie ?? "").split(";")[0] ?? "";
      assert.ok(cookie.startsWith("devmesh_show_closed=1"), "the revealed choice is remembered in its cookie");
      const items = await send(app.origin, { path: "/items", cookie });
      assert.equal(items.status, 200);
      const itemMain = mainOf(items.body);
      const itemList = readCollection(items.body, "items");
      assert.deepEqual(itemList.columns.map((column) => column.label),
        ["Title", "Type", "Status", "Client"]);
      // Work items offer Title and Client only: the two sort links, their absolute
      // destinations and the effective direction on the Title header.
      assert.deepEqual(
        itemList.columns.filter((column) => column.href !== "").map((column) => [column.label, column.href, column.sort]),
        [["Title", "/items?sort=title", "ascending"], ["Client", "/items?sort=client", ""]],
        "Work items offers Title and Client, the first marked as the effective sort",
      );
      const itemRow = itemList.historyRow(item.id)!;
      const itemCells = itemList.cellsOf(itemRow);
      assert.equal(itemCells.length, 4, "every item row keeps its four applicable cells");
      assert.equal(itemList.historyPeriods.length, 1, "the closed item is drawn in one revealed period");
      assert.deepEqual(itemList.historyIds, [item.id], "the revealed closed item is the only history row");
      assert.equal(itemList.historyRow(item.id)!.field("Title")!.links[0].href, `/items/${item.id}`);
      assert.equal(itemCells[0].column, "Title");
      assert.equal(itemCells[0].text, "Chase <it>", "the Title cell reads the title alone");
      assert.equal(itemRow.title, "Chase <it>");
      assert.equal(itemRow.href, `/items/${item.id}`);
      // The kind is its own Type cell, beside the title and outside the link.
      assert.equal(itemRow.kind, "Follow-up", "the item's kind is drawn in its own Type cell");
      assert.equal(itemCells[1].column, "Type");
      assert.equal(itemCells[1].text, "Follow-up", "the Type cell reads the kind alone");
      assert.equal(itemCells[2].column, "Status");
      assert.equal(itemCells[2].text, "Closed");
      assert.deepEqual(itemCells[3].links, [{ label: "A & B", href: `/clients/${a.clientId}` }]);
      assert.ok(!itemMain.includes("Chase <it>"), "the item title is escaped");
      const itemDetail = await send(app.origin, { path: itemRow.href });
      assert.equal(itemDetail.status, 200, "the item title opens its record");
      const itemClient = await send(app.origin, { path: itemCells[3].links[0].href });
      assert.equal(itemClient.status, 200, "the item's client opens the client");

      const meetings = await send(app.origin, { path: "/meetings" });
      assert.equal(meetings.status, 200);
      const meetingMain = mainOf(meetings.body);
      assert.deepEqual(headingsOf(meetings.body), ["Meetings"]);
      const meetingList = readCollection(meetings.body, "meetings");
      assert.deepEqual(meetingList.columns.map((column) => column.label),
        ["Title", "Meeting date", "Client"],
        "Meetings carries exactly its three associated fields");
      const meetingRow = meetingList.row(meeting.id)!;
      const meetingCells = meetingList.cellsOf(meetingRow);
      assert.equal(meetingCells.length, 3, "every meeting row has three cells");
      assert.deepEqual(meetingCells.map((cell) => [cell.column, cell.text]),
        [
          ["Title", "Kick <off>"],
          ["Meeting date", "Tue 29 Feb 2028"],
          ["Client", "A & B"],
        ],
        "each meeting cell reads its own value under its own header, with no placeholder fields");
      assert.ok(!meetingMain.includes("Not applicable"), "a meeting row draws no inapplicable-field mark");
      assert.equal(meetingRow.datetime, "2028-02-29");
      assert.match(meetingMain, /<time datetime="2028-02-29">Tue 29 Feb 2028<\/time>/);
      assert.deepEqual(badgesOf(meetingRow.outer), [], "a meeting carries no attention badge");
      const meetingDetail = await send(app.origin, { path: meetingRow.href });
      assert.equal(meetingDetail.status, 200, "the meeting title opens its record");
      const meetingClient = await send(app.origin, { path: meetingCells[2].links[0].href });
      assert.equal(meetingClient.status, 200, "the meeting's client opens the client");
    } finally {
      await app.close();
    }
  });

  it("marks overdue, due soon, absent and done tasks as the shared labels say", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Acme");
      const make = (
        title: string,
        dueDate: string | undefined,
        owner: string,
        status: "open" | "waiting" | "in_progress" | "done",
      ): Promise<{ readonly id: string }> =>
        app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title,
          ...(dueDate === undefined ? {} : { dueDate }),
          owner,
          status,
        });
      const overdue = await make("Overdue now", "2028-02-20", "Sam", "open");
      const seven = await make("Seven days", "2028-03-06", "Sam", "open");
      await make("Eight days", "2028-03-07", "Sam", "open");
      const finished = await make("Finished", "2028-02-20", "Sam", "done");
      const undated = await make("Undated", undefined, "", "open");
      // A dated waiting task keeps its amber workflow badge in Status and takes
      // the information tone for its own deadline, so the two facts never share
      // one colour.
      const waiting = await make("Waiting soon", "2028-03-06", "Sam", "waiting");
      const reply = await send(app.origin, { path: "/tasks" });
      const collection = readCollection(reply.body, "tasks");
      const byTitle = new Map(collection.rows.map((row) => [row.title, row]));
      assert.deepEqual(badgesOf(byTitle.get("Overdue now")!.field("Due date")!.markup), [{ label: "Overdue", tone: "danger" }]);
      assert.deepEqual(badgesOf(byTitle.get("Seven days")!.field("Due date")!.markup), [{ label: "Due soon", tone: "info" }],
        "a due-soon deadline takes the information tone");
      assert.deepEqual(badgesOf(byTitle.get("Eight days")!.field("Due date")!.markup), []);
      assert.equal(byTitle.has("Finished"), false, "a done task stays hidden while Show done is off");
      const revealed = await send(app.origin, { path: "/tasks", cookie: "devmesh_show_done=1" });
      const revealedList = readCollection(revealed.body, "tasks");
      const finishedRow = revealedList.historyRow(finished.id)!;
      assert.ok(finishedRow !== undefined, "Show done reveals the finished task");
      assert.deepEqual(badgesOf(finishedRow.field("Due date")!.markup), [], "a done task has no attention badge");
      assert.deepEqual(badgesOf(finishedRow.field("Status")!.markup), [{ label: "Done", tone: "success" }]);
      // The same record states its workflow status and its deadline separately.
      const waitingRow = collection.row(waiting.id)!;
      assert.deepEqual(badgesOf(waitingRow.field("Status")!.markup), [{ label: "Waiting", tone: "warning" }]);
      assert.deepEqual(badgesOf(waitingRow.field("Due date")!.markup), [{ label: "Due soon", tone: "info" }]);
      assert.deepEqual(badgesOf(collection.row(overdue.id)!.field("Status")!.markup), [{ label: "Open", tone: "neutral" }]);
      const undatedRow = collection.row(undated.id)!;
      assert.deepEqual(badgesOf(undatedRow.field("Due date")!.markup), [], "an undated task has no attention badge");
      assert.deepEqual(marksOf(undatedRow.field("Owner")!.markup), ["Not set:\u2014"]);
      assert.deepEqual(marksOf(undatedRow.field("Due date")!.markup), ["Not set:\u2014"]);
      assert.deepEqual(
        collection.cellsOf(undatedRow).map((cell) => cell.text),
        ["Undated", "Open", "\u2014", "\u2014", "Acme"],
        "an undated, unowned task reads its own words in its own cells",
      );
      void finished;
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The acceptance: two clients, one sorted table
// ---------------------------------------------------------------------------

describe("workspace lists: the acceptance read", () => {
  it("orders two clients' tasks by client and offers the Add task action beside them", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      // Zed's task is created first and titled so a title sort would put it
      // first; Acme's second, titled so a title sort would put it last. Only a
      // client sort can yield Acme's task before Zed's.
      const zed = await seedClient(app.store, "Zed");
      const acme = await seedClient(app.store, "Acme");
      const task1 = await app.store.createTask({
        clientId: zed.clientId,
        engagementId: zed.engagementId,
        title: "Alpha",
        dueDate: "2028-03-01",
      });
      const task2 = await app.store.createTask({
        clientId: acme.clientId,
        engagementId: acme.engagementId,
        title: "Omega",
        dueDate: "2028-03-02",
      });
      assert.equal(task1.id, "task-1");
      assert.equal(task2.id, "task-2");

      const reply = await send(app.origin, { path: "/tasks?sort=client" });
      assert.equal(reply.status, 200, reply.body);
      const collection = readCollection(reply.body, "tasks");
      assert.deepEqual(collection.ids, ["task-2", "task-1"], "Acme's task precedes Zed's");
      const client = collection.columns[4];
      assert.equal(client.label, "Client");
      // The plain Client heading carries the sort mark alone; the selected
      // Client field in the independent sorting group is the link to it.
      assert.equal(client.href, "", "the plain Client heading is not a link");
      assert.equal(client.sort, "ascending", "the Client heading is the effective, ascending one");
      const group = tasksSortGroupOf(reply.body);
      assert.deepEqual(group.fields.find((one) => one.label === "Client"),
        { label: "Client", href: "/tasks?sort=client", current: true },
        "the selected Client field links the absolute sort the page is using");
      assert.deepEqual(collection.columns.map((column) => column.sort || "-"),
        ["-", "-", "-", "-", "ascending"], "no other header claims the sort");
      assert.equal(collection.row("task-2")!.field("Client")!.text, "Acme");
      assert.equal(collection.row("task-1")!.field("Client")!.text, "Zed");
      assert.deepEqual(collection.add, { label: "Add task", href: "/new/task" });
      // The page pairs its one heading with that filled Add action above the
      // table, and the rows sit in the one named, keyboard-focusable region.
      const page = new Page(reply.body);
      const main = page.elements.find((one) => one.tag === "main")!;
      assert.deepEqual(headingsOf(reply.body), ["Tasks"], "one page heading");
      // The heading group, its counted summary and the shared control row with
      // the one Add task are all above the table, in that order.
      const intro = page.withAttr("data-tasks-hero")[0];
      const heading = page.descendants(intro).find((one) => one.tag === "h1");
      const summary = page.within(intro, "data-field").find((one) => attrOf(one, "data-field") === "summary");
      const toolbar = page.withAttr("data-tasks-toolbar")[0];
      const add = page.links(toolbar).find((anchor) => visibleText(anchor) === "Add task");
      assert.ok(intro !== undefined && heading !== undefined && summary !== undefined,
        "the illustrated heading group opens the collection");
      assert.equal(visibleText(heading), "Tasks");
      assert.equal(visibleText(summary), "2 tasks across 2 clients");
      assert.equal(page.within(intro, "data-tasks-illustration").length, 1, "the heading group keeps its artwork");
      assert.ok(add !== undefined && add.href === "/new/task", "the control row offers Add task");
      const tableAt = page.elements.indexOf(page.having("data-panel", "task-list")[0]);
      assert.ok(page.elements.indexOf(heading!) < page.elements.indexOf(summary!) &&
        page.elements.indexOf(summary!) < page.elements.indexOf(toolbar!) &&
        page.elements.indexOf(toolbar!) < tableAt,
        "the heading, its count, the controls and then the table come in that order");
      // The rows' region is named, keyboard-focusable and is the collection's scope.
      const region = page.within(main, "role").find((one) => attrOf(one, "role") === "region");
      assert.ok(region !== undefined, "one named region holds the table");
      assert.equal(attrOf(region, "aria-label"), "Tasks", "the region is named Tasks");
      assert.equal(attrOf(region, "tabindex"), "0", "the region is reachable by keyboard");
      assert.equal(page.within(main, "role").filter((one) => attrOf(one, "role") === "region").length, 1,
        "one named region in main");
      assert.deepEqual(collection.scope?.outer, region!.outer, "the collection's own scope is that region");
      assert.equal(collection.table !== undefined, true, "the collection keeps one semantic table");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Encoding and escaping
// ---------------------------------------------------------------------------

describe("workspace lists: ids and free text", () => {
  it("encodes each raw id once and never lets stored text create elements or attributes", async () => {
    const clientId = "client/a&b?c=d#e%20f";
    const taskId = "task/<x> \"y\" & 'z' %41";
    const itemId = "item/..?a=b";
    const meetingId = "meeting/%2F%26";
    const record = (
      title: string,
      id: string,
    ): {
      clientId: string;
      engagementId: string;
      title: string;
      projectId: undefined;
      id: string;
      context: string;
      archived: false;
    } => ({ clientId, engagementId: "eng/1", title, projectId: undefined, id, context: "", archived: false });
    const snapshot = {
      clients: [
        {
          id: clientId,
          name: 'Client "A" <b> & Co',
          background: "",
          contacts: "",
          stakeholders: "",
          objectives: "",
          requirements: "",
          archived: false,
        },
      ],
      engagements: [
        {
          id: "eng/1",
          clientId,
          name: "Engagement",
          objectives: "",
          status: "active" as const,
          archived: false,
        },
      ],
      projects: [],
      tasks: [
        {
          ...record('Draft "q" <script>alert(1)</script> & more', taskId),
          owner: "<i>Sam</i>",
          priority: "normal" as const,
          status: "in_progress" as const,
          dueDate: "2028-02-29",
        },
      ],
      items: [
        {
          ...record('</td><td onclick="x">Item', itemId),
          state: "closed" as const,
          kind: "decision" as const,
        },
      ],
      meetings: [{ ...record("<img src=x onerror=1>", meetingId), date: "2028-02-29", notes: "" }],
    } satisfies Snapshot;

    const cases = [
      { family: "tasks" as const, title: "Tasks", path: "/tasks", id: taskId, titleText: 'Draft "q" <script>alert(1)</script> & more' },
      { family: "items" as const, title: "Work items", path: "/items", id: itemId, titleText: '</td><td onclick="x">Item' },
      { family: "meetings" as const, title: "Meetings", path: "/meetings", id: meetingId, titleText: "<img src=x onerror=1>" },
    ];
    for (const one of cases) {
      const page = renderWorkspaceListPage(
        one.family,
        snapshot,
        NOW,
        undefined,
        { showDone: false, showClosed: one.family === "items" },
      );
      assert.deepEqual(headingsOf(page.html), [one.title]);
      const main = mainOf(page.html);
      const collection = readCollection(page.html, one.family);
      const drawnIds = [...collection.ids, ...collection.historyIds];
      assert.deepEqual(drawnIds, [one.id], "the stored id is stated on its own row, once");
      const row = collection.row(one.id) ?? collection.historyRow(one.id)!;
      const cells = collection.cellsOf(row);
      const expectedCells = one.family === "tasks" ? 5 : one.family === "items" ? 4 : 3;
      assert.equal(cells.length, expectedCells, "the injected markup never adds a cell");
      assert.deepEqual({ label: row.title, href: row.href }, {
        href: `/${one.family}/${encodeURIComponent(one.id)}`,
        label: one.titleText,
      });
      const clientCell = cells.find((cell) => cell.column === "Client")!;
      assert.equal(clientCell.column, "Client");
      assert.deepEqual(clientCell.links, [
        { href: `/clients/${encodeURIComponent(clientId)}`, label: 'Client "A" <b> & Co' },
      ]);
      const hrefs = rowHrefs(main, one.family);
      assert.equal(hrefs.length, 1, "exactly one detail link per record");
      assert.equal(hrefs[0], `/${one.family}/${encodeURIComponent(one.id)}`, "each raw id is one encoded segment");
      assert.ok(!hrefs[0].includes("<") && !hrefs[0].includes('"'), "the encoded segment carries no raw markup");
      // Only the renderer's own elements appear: nothing stored became a tag.
      const allowed = "main|a|span|time|div|table|colgroup|col|thead|tbody|tr|th|td|h1|p|svg|path|g|rect|circle|fieldset|legend|label|input|section|header|style|nav|ul|li|h2|h3|img|summary|details|select|option|button|form|em|b|i|dl|dt|dd";
      assert.ok(
        !new RegExp(`<(?!\\/?(?:${allowed})\\b)[^>]*>`).test(main),
        "stored text never becomes an element",
      );
      assert.ok(!/<[^>]*\son\w+=/.test(main), "stored text never becomes an event-handler attribute");
      const titleMarkup = row.field("Title")!.markup;
      for (const fragment of one.titleText.split(" ")) {
        assert.ok(titleMarkup.includes(escapeHtml(fragment)),
          `each stored fragment is escaped in its own cell: ${fragment}`);
      }
      if (one.family !== "meetings") {
        assert.ok(titleMarkup.includes(escapeHtml(one.titleText)),
          "the title appears as literal escaped text in its own cell");
      }
      assert.ok(!row.field("Title")!.markup.includes(one.titleText.replace(/</g, "<")),
        "the title never reaches the document as markup");
    }
    // The owner is stored text, never an enum: it is escaped verbatim.
    const tasks = renderWorkspaceListPage("tasks", snapshot, NOW);
    const ownerRow = readCollection(tasks.html, "tasks").rows[0];
    assert.equal(ownerRow.field("Owner")!.text, "<i>Sam</i>", "the owner reads literally");
    assert.ok(ownerRow.field("Owner")!.markup.includes("&lt;i&gt;Sam&lt;/i&gt;"), "the owner is escaped in the markup");
  });
});

// ---------------------------------------------------------------------------
// Ordering, sort links and aria-sort
// ---------------------------------------------------------------------------

describe("workspace lists: ordering and headers", () => {
  it("orders by Title and Client, reads the first query value, and marks only the effective header", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Alpha client");
      const b = await seedClient(app.store, "Beta client");
      const beta = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Beta",
        dueDate: "2028-03-10",
      });
      const alpha = await app.store.createTask({
        clientId: b.clientId,
        engagementId: b.engagementId,
        title: "Alpha",
        dueDate: "2028-02-20",
      });
      await app.store.createMeeting({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Earlier meeting",
        date: "2028-02-01",
      });
      await app.store.createItem({
        clientId: a.clientId,
        engagementId: a.engagementId,
        kind: "decision",
        title: "An item",
      });
      const titles = async (path: string): Promise<string[]> =>
        readCollection((await send(app.origin, { path })).body, "tasks").rows.map((row) => row.title);
      const sorts = (body: string, collection: string): string[] =>
        readCollection(body, collection).columns.map((column) => column.sort || "-");

      const bare = await send(app.origin, { path: "/tasks" });
      assert.deepEqual(await titles("/tasks"), ["Alpha", "Beta"], "the bare list is earliest due date first");
      assert.deepEqual(sorts(bare.body, "tasks"), ["-", "-", "-", "ascending", "-"],
        "only the effective header carries aria-sort");

      const bareGroup = tasksSortGroupOf(bare.body);
      assert.equal(bareGroup.label, "Sort by", "the group is labelled Sort by");
      assert.equal(readCollection(bare.body, "tasks").columns[0].label, "Title");
      assert.equal(readCollection(bare.body, "tasks").columns[0].href, "", "the plain Title heading links nothing");
      assert.deepEqual(bareGroup.fields,
        [
          { label: "Title", href: "/tasks?sort=title", current: false },
          { label: "Due date", href: "/tasks?sort=date", current: true },
          { label: "Client", href: "/tasks?sort=client", current: false },
        ],
        "the three field choices keep the ascending direction and mark Due date current");
      assert.deepEqual(bareGroup.direction.word, "Ascending", "the picker words the current direction");
      assert.deepEqual(bareGroup.direction.options.map((one) => [one.label, one.href]),
        [["Ascending", "/tasks?sort=date"], ["Descending", "/tasks?sort=date-desc"]],
        "the picker offers both directions for the current field");
      const titleHref = bareGroup.fields[0]!.href;
      assert.equal(titleHref, "/tasks?sort=title", "the Title field links its absolute sort");
      const byTitle = await send(app.origin, { path: titleHref });
      assert.deepEqual(readCollection(byTitle.body, "tasks").rows.map((row) => row.title),
        ["Alpha", "Beta"], "Title orders Alpha then Beta");
      assert.deepEqual(sorts(byTitle.body, "tasks"), ["ascending", "-", "-", "-", "-"],
        "the Title header is the only marked one");

      const clientColumn = readCollection(bare.body, "tasks").columns[4];
      assert.equal(clientColumn.label, "Client");
      const clientHref = bareGroup.fields[2]!.href;
      assert.equal(clientHref, "/tasks?sort=client", "the Client field links its absolute sort");
      const byClient = await send(app.origin, { path: clientHref });
      assert.deepEqual(readCollection(byClient.body, "tasks").rows.map((row) => row.title),
        ["Beta", "Alpha"], "Client orders Beta's client first");
      assert.deepEqual(sorts(byClient.body, "tasks"), ["-", "-", "-", "-", "ascending"]);

      // A repeated parameter reads its first value, exactly as a browser form does.
      const first = await send(app.origin, { path: "/tasks?sort=client&sort=title" });
      assert.deepEqual(readCollection(first.body, "tasks").rows.map((row) => row.title),
        ["Beta", "Alpha"], "the first sort value wins");
      assert.deepEqual(sorts(first.body, "tasks"), ["-", "-", "-", "-", "ascending"]);

      // Bare, empty and unsupported sorts all use the family default.
      for (const path of ["/tasks", "/tasks?sort=", "/tasks?sort=unknown"]) {
        assert.deepEqual(await titles(path), ["Alpha", "Beta"], `${path} uses the earliest due date`);
      }

      // An undated task sorts last, then by id.
      await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Undated",
        dueDate: undefined,
      });
      const undatedLast = await titles("/tasks");
      assert.equal(undatedLast[2], "Undated", "an undated task sorts last");

      const meetings = await send(app.origin, { path: "/meetings" });
      const meetingColumns = readCollection(meetings.body, "meetings").columns;
      assert.deepEqual(meetingColumns.map((column) => column.label),
        ["Title", "Meeting date", "Client"], "Meetings carries its three sortable fields");
      assert.deepEqual(meetingColumns.map((column) => column.href),
        ["/meetings?sort=title", "/meetings?sort=date", "/meetings?sort=client"],
        "the three meeting header destinations are unchanged");
      assert.deepEqual(sorts(meetings.body, "meetings"), ["-", "descending", "-"],
        "the meeting date header is descending on the default");

      const items = await send(app.origin, { path: "/items" });
      const itemColumns = readCollection(items.body, "items").columns;
      assert.deepEqual(itemColumns.map((column) => column.label),
        ["Title", "Type", "Status", "Client"],
        "work items show their four applicable columns, with no empty optional column");
      assert.equal(itemColumns[3].href, "/items?sort=client", "work items offer Title and Client sorting only");
      assert.deepEqual(itemColumns.map((column) => column.sort || "-"),
        ["ascending", "-", "-", "-"], "items default to an ascending Title");
      const itemFallback = await send(app.origin, { path: "/items?sort=date" });
      assert.deepEqual(sorts(itemFallback.body, "items"), ["ascending", "-", "-", "-"],
        "an unsupported date sort falls back to Title");
      assert.equal(alpha.id, "task-2");
      assert.equal(beta.id, "task-1");

      // A later bare GET restores the default ordering.
      const restored = await send(app.origin, { path: "/tasks" });
      assert.deepEqual(sorts(restored.body, "tasks"), ["-", "-", "-", "ascending", "-"],
        "a bare GET restores the default");

      // D2: the exact fixture, followed from the controls a person sees at 390 px.
      const d2 = await running(undefined, { fixedClock: true });
      try {
        const birch = await seedClient(d2.store, "Birch");
        const cedar = await seedClient(d2.store, "Cedar");
        const alder = await seedClient(d2.store, "Alder");
        await d2.store.createTask({ clientId: birch.clientId, engagementId: birch.engagementId, title: "Alpha", dueDate: "2028-03-03" });
        await d2.store.createTask({ clientId: cedar.clientId, engagementId: cedar.engagementId, title: "Bravo", dueDate: "2028-03-01" });
        await d2.store.createTask({ clientId: alder.clientId, engagementId: alder.engagementId, title: "Charlie", dueDate: "2028-03-02" });
        const arrival = await send(d2.origin, { path: "/tasks" });
        assert.equal(readRadioGroup(new Page(arrival.body), "Task view")?.selected, "list", "/tasks opens List");
        const arrivalList = readCollection(arrival.body, "tasks");
        const controls = (await arrivalList.observe(arrivalList.rows[0]!, { width: 390, theme: "light" })).sortLinks;
        assert.deepEqual(controls.map((one) => [one.label, one.href, one.direction, one.directionShown]),
          [
            ["Title", "/tasks?sort=title", "", false],
            ["Due date", "/tasks?sort=date", "ascending", true],
            ["Client", "/tasks?sort=client", "", false],
          ],
          "the phone sort group is Title, Due date and Client, the default due date worded ascending");
        assert.deepEqual(controls.map((one) => one.sort), ["", "ascending", ""],
          "one effective header carries the direction, beside the one worded control");
        for (const [label, order, key] of [
          ["Title", ["Alpha", "Bravo", "Charlie"], "title"],
          ["Due date", ["Bravo", "Charlie", "Alpha"], "date"],
          ["Client", ["Charlie", "Alpha", "Bravo"], "client"],
        ] as const) {
          const control = controls.find((one) => one.label === label)!;
          assert.equal(control.href, `/tasks?sort=${key}`, `the ${label} control leads to its own sort`);
          const destination = await send(d2.origin, { path: control.href });
          assert.equal(destination.status, 200, `${control.href} answers`);
          const page = readCollection(destination.body, "tasks");
          assert.equal(readRadioGroup(new Page(destination.body), "Task view")?.selected, "list",
            `${control.href} opens List`);
          assert.deepEqual(page.rows.map((row) => row.title), [...order],
            `following ${label} orders the cards ${order.join(", ")}`);
          const seen = await page.observe(page.rows[0]!, { width: 390, theme: "light" });
          const active = seen.sortLinks.filter((one) => one.sort !== "");
          assert.deepEqual(active.map((one) => [one.label, one.sort]), [[label, "ascending"]],
            `${control.href} marks only the chosen key, ascending`);
          assert.deepEqual(seen.sortLinks.filter((one) => one.directionShown).map((one) => [one.label, one.direction]),
            [[label, "ascending"]], `${control.href} words the chosen key ascending beside its control`);
        }
      } finally {
        await d2.close();
      }
    } finally {
      await app.close();
    }
  });

  // D2: the example records with Show done on: the List order is resolved once
  // and restored inside each revealed completed week, which keeps its own period
  // membership and order while every group repeats the selected List ranking.
  it("restores the List order within each revealed completed period and derives descending from the selector", async () => {
    let clock = new Date(2026, 11, 7, 12, 0, 0);
    const seeded = await openStore(tempDir(), { now: () => clock });
    const app = await running(undefined, { fixedClock: true, store: seeded });
    try {
      // Three completed weeks of the reference December 2026: the client names
      // order C before A before B, the titles A, B, C, and the due dates B, C, A.
      const alder = await seedClient(app.store, "Alder");
      const cedar = await seedClient(app.store, "Cedar");
      const birch = await seedClient(app.store, "Birch");
      const task = (client: { clientId: string; engagementId: string }, title: string, dueDate: string, status: "open" | "done" = "done") =>
        app.store.createTask({ clientId: client.clientId, engagementId: client.engagementId, title, dueDate, status });
      app.ticks.set(clock);
      await task(cedar, "B", "2026-12-01");
      await task(birch, "C", "2026-12-02");
      await task(alder, "A", "2026-12-03");
      clock = new Date(2026, 11, 14, 12, 0, 0);
      app.ticks.set(clock);
      await task(cedar, "E", "2026-12-08");
      await task(birch, "F", "2026-12-09");
      await task(alder, "D", "2026-12-10");
      clock = new Date(2026, 11, 21, 12, 0, 0);
      app.ticks.set(clock);
      await task(alder, "G", "2026-12-16");
      await task(alder, "Wait", "2026-12-22", "open");

      const read = (body: string) => readCollection(body, "tasks");
      const weeksOf = (body: string): { period: string; titles: string[]; dates: string[]; ids: string[] }[] =>
        read(body).historyPeriods.map((period) => ({
          period: period.kind,
          titles: period.rows.map((row) => row.title),
          dates: period.rows.map((row) => row.datetime),
          ids: period.rows.map((row) => row.id),
        }));
      const plain = await send(app.origin, { path: "/tasks?sort=date" });
      assert.deepEqual(read(plain.body).rows.map((row) => row.title), ["Wait"],
        "only the open task leads the List");
      assert.deepEqual(read(plain.body).historyPeriods, [], "no history draws before Show done is submitted");

      const show = await send(app.origin, {
        method: "POST",
        path: "/preferences/history",
        form: { kind: "done", value: "1", returnTo: "/tasks", sort: "date" },
      });
      assert.equal(show.status, 303, "a valid Show done submission redirects");
      assert.equal(show.headers.location, "/tasks?sort=date", "the remembered return keeps the List sort");
      const cookie = String((Array.isArray(show.headers["set-cookie"]) ? show.headers["set-cookie"][0] : show.headers["set-cookie"]) ?? "");
      assert.ok(cookie.includes("devmesh_show_done=1"), `the submission sets its own cookie: ${cookie}`);
      const remember = cookie.split(";")[0] ?? "";
      const withCookie = async (path: string): Promise<string> => {
        const reply = await send(app.origin, { path, cookie: remember });
        assert.equal(reply.status, 200, `${path} answers with the remembered preference`);
        return reply.body;
      };

      const ascending = weeksOf(await withCookie("/tasks?sort=date"));
      assert.deepEqual(ascending.map((one) => one.titles),
        [["G"], ["E", "F", "D"], ["B", "C", "A"]],
        "date ascending repeats the List order inside every completed week");
      assert.deepEqual(ascending.map((one) => one.dates),
        [
          ["2026-12-21"],
          ["2026-12-14", "2026-12-14", "2026-12-14"],
          ["2026-12-07", "2026-12-07", "2026-12-07"],
        ],
        "the completion dates and per-period counts are retained");
      const counted = read(await withCookie("/tasks?sort=date")).historyPeriods;
      assert.deepEqual(counted.map((one) => one.count), ["1", "3", "3"], "each revealed period keeps its count");

      for (const [path, expected] of [
        ["/tasks?sort=title", [["G"], ["D", "E", "F"], ["A", "B", "C"]]],
        ["/tasks?sort=client", [["G"], ["D", "F", "E"], ["A", "C", "B"]]],
        ["/tasks?sort=title-desc", [["G"], ["F", "E", "D"], ["C", "B", "A"]]],
        ["/tasks?sort=client-desc", [["G"], ["E", "F", "D"], ["B", "C", "A"]]],
        ["/tasks?sort=date-desc", [["G"], ["D", "F", "E"], ["A", "C", "B"]]],
      ] as const) {
        assert.deepEqual(weeksOf(await withCookie(path)).map((one) => one.titles), expected,
          `${path} orders each completed week by the selected List key`);
      }
    } finally {
      await app.close();
      await seeded.close();
    }
  });

  it("shows all 25 visible records exactly once, in selector order", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Bulk & Co");
      const taskIds: string[] = [];
      const itemIds: string[] = [];
      const meetingIds: string[] = [];
      for (let n = 0; n < 25; n++) {
        const task = await app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title: `Task ${String(n).padStart(2, "0")}`,
          dueDate: `2028-03-${String((n % 25) + 1).padStart(2, "0")}`,
        });
        taskIds.push(task.id);
        const item = await app.store.createItem({
          clientId: a.clientId,
          engagementId: a.engagementId,
          kind: "question",
          title: `Item ${String(n).padStart(2, "0")}`,
        });
        itemIds.push(item.id);
        const meeting = await app.store.createMeeting({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title: `Meeting ${String(n).padStart(2, "0")}`,
          date: `2028-04-${String((n % 25) + 1).padStart(2, "0")}`,
        });
        meetingIds.push(meeting.id);
      }
      for (const family of ["tasks", "items", "meetings"] as const) {
        const reply = await send(app.origin, { path: `/${family}` });
        assert.equal(reply.status, 200);
        const created = family === "tasks" ? taskIds : family === "items" ? itemIds : meetingIds;
        // Meetings order latest date first, so reversed creation order; tasks keep
        // creation order (each due the day of its index) and items are
        // title-ascending in creation order.
        const expected = family === "meetings" ? created.slice().reverse() : created.slice();
        const list = readCollection(reply.body, family);
        const ids = list.ids;
        assert.deepEqual(ids, expected, `${family} renders all 25 ids exactly once, in selector order`);
        assert.equal(new Set(ids).size, 25, `${family} repeats no record`);
        // Each row's one family-detail link names its own record URL, in the
        // row order the table draws.
        assert.deepEqual(
          rowHrefs(reply.body, family),
          expected.map((id) => `/${family}/${encodeURIComponent(id)}`),
          `${family} links each row to its own record, in the same order`,
        );
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Archive visibility
// ---------------------------------------------------------------------------

describe("workspace lists: archive visibility", () => {
  it("re-selects rows after a project is archived on the running server", async () => {
    const app = await running();
    try {
      const a = await seedClient(app.store, "Scoped");
      const project = await app.store.createProject({ engagementId: a.engagementId, name: "Project" });
      const linked = {
        task: await app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          projectId: project.id,
          title: "Linked task",
          dueDate: "2028-03-01",
        }),
        item: await app.store.createItem({
          clientId: a.clientId,
          engagementId: a.engagementId,
          projectId: project.id,
          kind: "decision",
          title: "Linked item",
        }),
        meeting: await app.store.createMeeting({
          clientId: a.clientId,
          engagementId: a.engagementId,
          projectId: project.id,
          title: "Linked meeting",
          date: "2028-03-01",
        }),
      };
      const siblings = {
        task: await app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title: "Free task",
          dueDate: "2028-03-02",
        }),
        item: await app.store.createItem({
          clientId: a.clientId,
          engagementId: a.engagementId,
          kind: "decision",
          title: "Free item",
        }),
        meeting: await app.store.createMeeting({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title: "Free meeting",
          date: "2028-03-02",
        }),
      };
      const familyOf = { tasks: "task", items: "item", meetings: "meeting" } as const;
      for (const family of ["tasks", "items", "meetings"] as const) {
        const reply = await send(app.origin, { path: `/${family}` });
        assert.deepEqual(
          new Set(readCollection(reply.body, family).ids),
          new Set([linked[familyOf[family]].id, siblings[familyOf[family]].id]),
          `${family} shows both rows before the archive`,
        );
      }
      const archived = await send(app.origin, {
        method: "POST",
        path: `/projects/${encodeURIComponent(project.id)}/archive`,
        form: {},
      });
      assert.equal(archived.status, 303, "the archive endpoint accepts the ordinary POST");
      for (const family of ["tasks", "items", "meetings"] as const) {
        const reply = await send(app.origin, { path: `/${family}` });
        assert.equal(reply.status, 200);
        assert.deepEqual(readCollection(reply.body, family).ids, [siblings[familyOf[family]].id],
          `${family} keeps only the projectless sibling`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Read-only boundary
// ---------------------------------------------------------------------------

describe("workspace lists: the read-only boundary", () => {
  it("reads one snapshot and one clock value per GET, writes nothing and carries no script", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Read only");
      await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Task",
        dueDate: "2028-02-29",
      });
      const before = app.store.snapshot();
      const beforeActivity = JSON.stringify(before.activity ?? []);
      for (const path of ["/tasks", "/items", "/meetings", "/tasks?sort=title", "/tasks?sort=client"]) {
        const snapshots = app.counted.snapshots();
        const clockCalls = app.ticks.calls();
        const mutations = app.counted.mutations();
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, path);
        assert.equal(app.counted.snapshots() - snapshots, 1, `${path} reads exactly one snapshot`);
        assert.equal(app.ticks.calls() - clockCalls, 1, `${path} reads the clock exactly once`);
        assert.equal(app.counted.mutations() - mutations, 0, `${path} mutates nothing`);
        assert.ok(!/<script/i.test(reply.body), `${path} carries no client script`);
      }
      assert.deepEqual(app.store.snapshot(), before, "the snapshot is unchanged");
      assert.equal(JSON.stringify(app.store.snapshot().activity ?? []), beforeActivity, "the journal is unchanged");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

describe("workspace lists: guards", () => {
  it("refuses a POST with 405 and Allow: GET and refuses every non-exact spelling", async () => {
    const app = await running();
    try {
      for (const index of INDICES) {
        const refused = await send(app.origin, { method: "POST", path: index.path, form: { title: "x" } });
        assert.equal(refused.status, 405, `${index.path} refuses a POST`);
        assert.equal(refused.headers["allow"], "GET");
        for (const path of [
          `${index.path}/`,
          `${index.path}/new`,
          `${index.path}/some-id/other`,
        ]) {
          const reply = await send(app.origin, { path });
          assert.equal(reply.status, 404, `${path} is unregistered`);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("falls through to the extension, with no query, when a slot is omitted", async () => {
    const seen: RouteRequest[] = [];
    const recording = (): { method: "GET"; render(request: RouteRequest): { status: number; body: string } } => ({
      method: "GET",
      render(request) {
        seen.push(request);
        return { status: 200, body: "handled" };
      },
    });
    const routes = (): Routes => ({
      home: { get: recording() as never },
      health: { get: recording() as never },
      hierarchy: {
        match: (path: string) => (path === "/tasks" ? path : null),
        route: () => recording() as never,
      },
    });
    const store = await openStore(tempDir());
    const server = await startServer({ store, port: 0, routes: routes() });
    try {
      const reply = await send(server.origin, { path: "/tasks?sort=title" });
      assert.equal(reply.status, 200, reply.body);
      assert.equal(reply.body, "handled");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].path, "/tasks");
      assert.equal(seen[0].query, undefined, "an extension route never receives a query");
    } finally {
      await server.close();
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The shared region and stylesheet
// ---------------------------------------------------------------------------

describe("workspace lists: the scroll region", () => {
  it("uses one focusable, labelled region so a keyboard user can reach the last column", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Wide");
      for (let n = 0; n < 3; n++) {
        await app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title: `A rather long task title ${n} with words that wrap`,
          owner: "Alexandra Samuelson",
          dueDate: "2028-02-29",
        });
      }
      const reply = await send(app.origin, { path: "/tasks" });
      const main = mainOf(reply.body);
      assert.equal(main.match(/role="region"/g)?.length, 1, "exactly one named region");
      assert.equal(main.match(/<table[ >]/g)?.length, 1, "exactly one semantic table");
      const list = readCollection(reply.body, "tasks");
      assert.equal(list.scope !== undefined, true, "the collection draws inside its own named region");
      assert.equal(list.table !== undefined, true, "the collection keeps one semantic table");
      assert.equal(list.scope!.outer.includes("table-scroll"), true, "the region is the table's own scroll box");
      assert.equal(visibleText(list.scope), visibleText(list.table), "the region holds the table and nothing else");
      const style = cascadeStyle(reply.body);
      assert.ok(style.includes(".table-scroll{max-width:100%;overflow-x:auto"), "the region scrolls itself");
      assert.ok(style.includes(".table-scroll:focus-visible"), "the region shows visible focus");
      assert.ok(!style.includes("body{overflow-x"), "the page itself never scrolls sideways");
      // A keyboard user reaches the last column's sort control: the three sort
      // links paint, no ancestor hides or clips them, and Tab lands on each.
      const seen = await list.observe(list.rows[0]!, { width: 390, theme: "light" });
      assert.deepEqual(seen.sortLinks.map((link) => [link.label, link.reachable]),
        [["Title", true], ["Due date", true], ["Client", true]],
        "the three sort controls are all keyboard reachable at 390 px");
      assert.equal(seen.sortLinks.filter((link) => link.visible).length, 3, "all three sort controls paint on a phone");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The Tasks-specific phone reflow markup
// ---------------------------------------------------------------------------

describe("workspace lists: the phone reflow hooks", () => {
  it("keeps every field in its own cell and reads the phone card from its own labels", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      // The acceptance's local day: 2028-03-01, so a 2028-02-29 due date is overdue.
      app.ticks.set(new Date(2028, 2, 1, 12, 0, 0));
      const a = await seedClient(app.store, "A");
      const task = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Renew",
        owner: "Sam",
        dueDate: "2028-02-29",
      });
      const reply = await send(app.origin, { path: "/tasks" });
      const main = mainOf(reply.body);
      // One table, one header row group, one header and one body row, and each
      // stored field read once from the cell that draws it.
      assert.equal(main.match(/<table/g)?.length, 1, "one table");
      assert.equal(main.match(/<thead role="rowgroup">/g)?.length, 1, "one header row group");
      assert.equal(main.match(/<tr role="row"[^>]*>/g)?.length, 2, "one header and one body row");
      assert.match(main, /<tbody role="rowgroup">/, "the body is one row group");
      assert.equal(main.match(/role="columnheader"/g)?.length, 5, "five columnheader roles");
      assert.equal(main.match(/role="cell"/g)?.length, 5, "five cell roles");
      const list = readCollection(reply.body, "tasks");
      assert.ok(list.table !== undefined, "the collection draws one semantic table");
      assert.equal(attrOf(list.table, "role"), "table",
        "the Tasks table keeps the table role so a screen reader reads it as one table");
      assert.deepEqual(list.columns.map((column) => column.label),
        ["Title", "Status", "Owner", "Due date", "Client"], "the five columns keep their names");
      const row = list.row(task.id)!;
      assert.deepEqual(
        list.cellsOf(row).map((cell) => cell.text),
        ["Renew", "Open", "Sam", "Tue 29 Feb 2028 Overdue", "A"],
        "each stored field is read once, in column order",
      );
      assert.equal(list.cellsOf(row).length, 5, "each record is one five-cell row");
      assert.equal(row.datetime, "2028-02-29", "the due date keeps its stored day");
      assert.deepEqual(badgesOf(row.field("Due date")!.markup), [{ label: "Overdue", tone: "danger" }],
        "the overdue attention badge keeps its written label and tone");
      assert.deepEqual({ label: row.title, href: row.href }, { label: "Renew", href: `/tasks/${task.id}` },
        "the title is the record's own link");
      assert.deepEqual(list.cellsOf(row)[4].links, [{ label: "A", href: `/clients/${a.clientId}` }],
        "the client cell links its client");
      // At 390 px each of the three later fields shows exactly one visible label
      // beside its own value, and the status and owner headings stay hidden.
      for (const theme of ["light", "dark"] as const) {
        const seen = await list.observe(row, { width: 390, theme });
        assert.deepEqual(seen.rows[0]!.fields.map((field) => [field.label, field.value]),
          [["Owner", "Sam"], ["Due date", "Tue 29 Feb 2028 Overdue"], ["Client", "A"]],
          `${theme}: the card reads Owner, Due date and Client, each with one label`);
        assert.deepEqual(seen.rows[0]!.labels, ["Owner", "Due date", "Client"],
          `${theme}: each of the three labels appears once within the card`);
        assert.deepEqual(seen.sortLinks.map((link) => [link.label, link.direction, link.directionShown]),
          [["Title", "", false], ["Due date", "ascending", true], ["Client", "", false]],
          `${theme}: only the active control words its direction`);
        assert.deepEqual(seen.rows[0]!.firstLine.leading, "Title", `${theme}: the linked title leads the first line`);
        assert.deepEqual(seen.rows[0]!.firstLine.trailing, "Status", `${theme}: the written status trails it`);
      }
      // A missing owner and due date each show a visible em dash named Not set.
      const blank = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Blank",
        status: "open",
      });
      const second = readCollection((await send(app.origin, { path: "/tasks?sort=title" })).body, "tasks");
      const missing = second.rows.find((one) => one.title === "Blank")!;
      assert.deepEqual(marksOf(missing.field("Owner")!.markup), ["Not set:\u2014"], "the missing owner is announced");
      assert.deepEqual(marksOf(missing.field("Due date")!.markup), ["Not set:\u2014"], "the missing due date is announced");
      assert.equal(missing.datetime, "", "a blank task carries no time element");
      assert.ok(blank.id !== "");
      assert.deepEqual((await second.observe(missing, { width: 390, theme: "light" })).rows[0]!.fields.map((field) => [field.label, field.value]),
        [["Owner", "\u2014"], ["Due date", "\u2014"], ["Client", "A"]],
        "the missing values still pair with their labels on a phone");
      // The two plain collections share one responsive hook of their own: the
      // same five associated headers in cell order, a named sort group above the
      // rows and one label/value pair per field in every body row.
      const item = await app.store.createItem({
        clientId: a.clientId,
        engagementId: a.engagementId,
        kind: "decision",
        title: "An item",
        state: "open",
      });
      const meeting = await app.store.createMeeting({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "A meeting",
        date: "2028-02-29",
      });
      for (const family of ["items", "meetings"] as const) {
        const body = (await send(app.origin, { path: `/${family}` })).body;
        const page = mainOf(body);
        assert.ok(!page.includes("tasks-table"), `${family} keeps its own hook, not the Tasks one`);
        const headers = family === "items" ? 4 : 3;
        assert.equal(page.match(/role="columnheader"/g)?.length, headers, `${family} keeps one columnheader role per column`);
        assert.match(page, /<tbody role="rowgroup">/, `${family} keeps its body row group`);
        const list = readCollection(body, family);
        assert.equal(list.cellsOf(list.rows[0]!).length, headers, `${family} keeps one cell per column in its row`);
        const pair = list.rows[0]!.kind === "Decision" ? item : meeting;
        const observed = await list.observe(list.row(pair.id)!, { width: 390, theme: "light" });
        assert.deepEqual(observed.sortGroup.label, "Sort by", `${family} names its header row as the sort group`);
        assert.deepEqual(
          observed.pairs.filter((one) => one.labelShown).map((one) => [one.column, one.label]),
          (family === "items"
            ? []
            : [["Meeting date", "Meeting date"], ["Client", "Client"]]),
          `${family} shows a phone label only where its phone card words one`,
        );
        assert.ok(observed.pairs.every((one) => one.fits), `${family} pairs fit the card at 390 px`);
        assert.equal(list.columns.length, headers, `${family} keeps its labelled columns`);
        assert.ok(list.scope !== undefined, `${family} draws inside its own named region`);
        assert.equal(attrOf(list.scope, "role"), "region", `${family} scroll box keeps the region role`);
        assert.equal(attrOf(list.scope, "tabindex"), "0", `${family} scroll box stays keyboard focusable`);
        assert.ok((attrOf(list.scope, "aria-label") ?? "") !== "", `${family} scroll box keeps its accessible name`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The two plain collections at both widths: the acceptance records
// ---------------------------------------------------------------------------

describe("workspace lists: Work items and Meetings at 390 and 1366 px", () => {
  it("fits each record's complete pairs on a phone and keeps the item's kind beneath its title", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      app.ticks.set(new Date(2028, 2, 1, 12, 0, 0));
      const northwind = await seedClient(app.store, "Northwind Advisory");
      const item = await app.store.createItem({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        kind: "decision",
        title: "Draft the quarterly plan",
        state: "open",
      });
      const meeting = await app.store.createMeeting({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        title: "Quarterly review",
        date: "2028-02-29",
      });

      // D1: the open Decision, read by its stored id at 390 px in both themes.
      const itemsBody = (await send(app.origin, { path: "/items" })).body;
      const items = readCollection(itemsBody, "items");
      assert.equal(items.ids.length, 1, "GET /items shows one record");
      const itemRow = items.row(item.id)!;
      assert.deepEqual({ label: itemRow.title, href: itemRow.href },
        { label: "Draft the quarterly plan", href: `/items/${item.id}` }, "the linked title is the D1 record");
      assert.equal(itemRow.kind, "Decision", "the Decision kind is drawn on its own line");
      for (const theme of ["light", "dark"] as const) {
        const seen = await items.observe(itemRow, { width: 390, theme });
        assert.equal(seen.sortLabel?.visible, true, `${theme}: the phone sort group is labelled Sort by`);
        assert.deepEqual(seen.sortGroup.links.map((link) => [link.label, link.href, link.sort]),
          [["Title", "/items?sort=title", "ascending"], ["Client", "/items?sort=client", ""]],
          `${theme}: Work items offers Title and Client and marks the effective direction once`);
        // No optional field is populated and no optional column is drawn, so the
        // phone record carries no optional line and no placeholder mark.
        assert.deepEqual(
          seen.pairs.filter((one) => one.labelShown).map((one) => [one.column, one.label, one.value]),
          [],
          `${theme}: an item with neither optional value shows zero optional lines`,
        );
        assert.deepEqual(seen.pairs.map((one) => [one.column, one.value]),
          [["Title", "Draft the quarterly plan"], ["Type", "Decision"], ["Status", "Open"], ["Client", "Northwind Advisory"]],
          `${theme}: the four applicable fields are the D1 record's own`);
        assert.ok(seen.pairs.every((one) => one.fits), `${theme}: every pair fits the card at its initial position`);
        assert.ok(seen.horizontalFit, `${theme}: the table needs no sideways scroll`);
        assert.equal(seen.tableMinWidth, 0, `${theme}: the phone rule replaces the shared 32rem minimum`);
        const layout = seen.rows[0]!;
        assert.deepEqual(layout.tracks.length, 3, `${theme}: the phone record is a three-track grid`);
        assert.equal(layout.firstLine.leading, "Title", `${theme}: the linked title leads the first line`);
        assert.equal(layout.firstLine.trailing, "Status", `${theme}: the status sits at the trailing edge`);
        assert.equal(layout.firstLine.trailingText, "Open", `${theme}: the trailing status reads Open`);
        assert.deepEqual(layout.firstLine.leadingLink,
          { label: "Draft the quarterly plan", href: `/items/${item.id}` },
          `${theme}: the title link carries the whole title`);
        assert.deepEqual(layout.fields, [], `${theme}: the record shows no optional labelled line`);
        assert.deepEqual(layout.labels, [], `${theme}: no phone label paints in the record`);
        assert.deepEqual(seen.kind, { text: "Decision", visible: true, sameCell: false, beneathTitle: false },
          `${theme}: Decision is a visible type in its own cell, not beneath the title`);
        assert.deepEqual(seen.pairs[0].links, [{ label: "Draft the quarterly plan", href: `/items/${item.id}` }],
          `${theme}: the Title cell's whole text is the one link`);
        assert.deepEqual(seen.pairs[3].links, [{ label: "Northwind Advisory", href: `/clients/${northwind.clientId}` }],
          `${theme}: the Client value is the client link`);
      }
      const itemDetail = await send(app.origin, { path: itemRow.href });
      assert.equal(itemDetail.status, 200, "the item title opens its record");
      const itemClient = await send(app.origin, { path: (await items.observe(itemRow, { width: 390, theme: "light" })).pairs[3].links[0].href });
      assert.equal(itemClient.status, 200, "the client name opens its client record");

      // D2: the meeting, read by its stored id at 390 px in both themes.
      const meetingsBody = (await send(app.origin, { path: "/meetings" })).body;
      const meetings = readCollection(meetingsBody, "meetings");
      assert.equal(meetings.ids.length, 1, "GET /meetings shows one record");
      const meetingRow = meetings.row(meeting.id)!;
      assert.deepEqual({ label: meetingRow.title, href: meetingRow.href },
        { label: "Quarterly review", href: `/meetings/${meeting.id}` }, "the linked meeting title is the D2 record");
      for (const theme of ["light", "dark"] as const) {
        const seen = await meetings.observe(meetingRow, { width: 390, theme });
        assert.equal(seen.sortLabel?.visible, true, `${theme}: the phone sort group is labelled Sort by`);
        assert.deepEqual(seen.sortGroup.links.map((link) => [link.label, link.href, link.sort]),
          [
            ["Title", "/meetings?sort=title", ""],
            ["Meeting date", "/meetings?sort=date", "descending"],
            ["Client", "/meetings?sort=client", ""],
          ],
          `${theme}: Meetings offers Title, Meeting date and Client, the date marked descending`);
        const pairs = seen.pairs.filter((one) => one.labelShown);
        assert.deepEqual(pairs.map((one) => [one.label, one.value]),
          [
            ["Meeting date", "Tue 29 Feb 2028"],
            ["Client", "Northwind Advisory"],
          ],
          `${theme}: exactly the two labelled values follow the linked title`);
        assert.deepEqual(seen.pairs.map((one) => [one.column, one.value]),
          [
            ["Title", "Quarterly review"],
            ["Meeting date", "Tue 29 Feb 2028"],
            ["Client", "Northwind Advisory"],
          ],
          `${theme}: the three meeting fields carry the D1 record`);
        assert.ok(seen.pairs.every((one) => one.fits), `${theme}: every meeting pair fits the card`);
        assert.deepEqual(pairs[0].links, [], `${theme}: the date is words, not a link`);
        assert.deepEqual(pairs[1].links, [{ label: "Northwind Advisory", href: `/clients/${northwind.clientId}` }],
          `${theme}: the client value is the client link`);
        assert.deepEqual(seen.rows[0]!.labels, ["Meeting date", "Client"],
          `${theme}: only the two labelled values paint inside the phone card`);
        assert.equal(seen.rows[0]!.firstLine.leading, "Title", `${theme}: the linked title leads the card`);
        assert.deepEqual(seen.meeting?.title, "Quarterly review", `${theme}: the singleton keeps its stored title`);
        assert.equal(seen.meeting?.secondary, "", `${theme}: a singleton carries no secondary context`);
        assert.equal(seen.meeting?.date, "Tue 29 Feb 2028", `${theme}: the readable date includes the year`);
      }
      const meetingClient = await send(app.origin, { path: (await meetings.observe(meetingRow, { width: 390, theme: "light" })).pairs[2].links[0].href });
      assert.equal(meetingClient.status, 200, "the meeting's client name opens its client record");

      // D3: at 1366 px the title link carries the whole title, the kind is a
      // visible Type cell beside it and the desktop headings name each field
      // instead of hidden phone labels.
      for (const theme of ["light", "dark"] as const) {
        const wide = await items.observe(itemRow, { width: 1366, theme });
        assert.deepEqual(items.columns.map((column) => column.label),
          ["Title", "Type", "Status", "Client"],
          `${theme}: the desktop table shows only the four applicable columns`);
        assert.deepEqual(wide.pairs[0].links, [{ label: "Draft the quarterly plan", href: `/items/${item.id}` }],
          `${theme}: the link's full text is the title`);
        assert.deepEqual(wide.kind, { text: "Decision", visible: true, sameCell: false, beneathTitle: false },
          `${theme}: Decision is a distinct type in its own cell beside the title`);
        assert.ok(wide.pairs.every((one) => !one.labelShown), `${theme}: the phone labels are hidden on a desktop`);
        assert.equal(wide.sortLabel?.visible, false, `${theme}: the phone Sort by label is hidden on a desktop`);
        assert.ok(wide.horizontalFit, `${theme}: the desktop table fits its card`);
      }

      // D1 at 1366 px: exactly the three sortable headings and one corresponding
      // row, the date and client sized to their content with the title wrapping.
      for (const theme of ["light", "dark"] as const) {
        const wide = await meetings.observe(meetingRow, { width: 1366, theme });
        assert.deepEqual(meetings.columns.map((column) => column.label),
          ["Title", "Meeting date", "Client"], `${theme}: the desktop table shows exactly the three fields`);
        assert.deepEqual(meetings.columns.map((column) => [column.label, column.href, column.sort]),
          [
            ["Title", "/meetings?sort=title", ""],
            ["Meeting date", "/meetings?sort=date", "descending"],
            ["Client", "/meetings?sort=client", ""],
          ],
          `${theme}: the three desktop headings link their absolute sorts with Meeting date the single effective one`);
        assert.deepEqual(wide.pairs.map((one) => [one.column, one.value]),
          [
            ["Title", "Quarterly review"],
            ["Meeting date", "Tue 29 Feb 2028"],
            ["Client", "Northwind Advisory"],
          ],
          `${theme}: the desktop row reads the three associated values`);
        assert.ok(wide.pairs.every((one) => !one.labelShown), `${theme}: the phone labels are hidden on a desktop`);
        assert.equal(wide.sortLabel?.visible, false, `${theme}: the phone Sort by label is hidden on a desktop`);
        assert.equal(wide.meeting?.primary, "Quarterly review", `${theme}: the linked title is the stored title`);
        assert.equal(wide.meeting?.secondary, "", `${theme}: a singleton carries no secondary line`);
        assert.equal(wide.meeting?.date, "Tue 29 Feb 2028", `${theme}: the date includes the year`);
        assert.equal(wide.meeting?.dateOneLine, true, `${theme}: the date stays on one line`);
        assert.equal(wide.meeting?.titleReflows, true, `${theme}: the title column keeps room to wrap`);
        assert.equal(wide.meeting?.fits, true, `${theme}: the record fits the card`);
      }
    } finally {
      await app.close();
    }
  });

  it("D2: keeps a duplicate active client's identifier together and the date column on one line at 1366 px", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      app.ticks.set(new Date(2026, 11, 5, 12, 0, 0));
      const first = await app.store.createClient({ name: "Northwind Advisory" });
      const duplicate = await app.store.createClient({ name: "Northwind Advisory" });
      assert.deepEqual([first.id, duplicate.id], ["client-1", "client-2"]);
      const engagement = await app.store.createEngagement({ clientId: first.id, name: "Q1 growth plan" });
      const meeting = await app.store.createMeeting({
        clientId: first.id,
        engagementId: engagement.id,
        title: "Board check-in",
        date: "2026-12-30",
      });
      const body = (await send(app.origin, { path: "/meetings" })).body;
      const list = readCollection(body, "meetings");
      const row = list.row(meeting.id)!;
      assert.deepEqual(row.field("Client")!.links,
        [{ label: "Northwind Advisory (Client #1)", href: "/clients/client-1" }],
        "the complete client link reads the qualified name");
      for (const theme of ["light", "dark"] as const) {
        const seen = await list.observe(row, { width: 1366, theme });
        assert.equal(seen.meeting?.date, "Wed 30 Dec 2026", `${theme}: the readable date includes the year`);
        assert.equal(seen.meeting?.dateOneLine, true, `${theme}: the date stays on one line at 1366 px`);
        assert.ok(seen.meeting?.identifiers.some((one) => one.text === "(Client #1)" && one.intact),
          `${theme}: the generated client identifier is kept together`);
        assert.ok((seen.meeting?.titleRoomPx ?? 0) >= 80,
          `${theme}: the title column keeps room to wrap beside the date and the client`);
        assert.equal(seen.meeting?.fits, true, `${theme}: the date and identifier fit their columns`);
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Work items: the conditional optional columns, their phone lines and the
// revised empty copy (D1 and D2)
// ---------------------------------------------------------------------------

describe("workspace lists: Work items' conditional optional columns", () => {
  const enrichment = (
    items: readonly { readonly id: string; readonly title: string; readonly kind: "question" | "decision" | "commitment" | "blocker" | "waiting" | "follow_up"; readonly state: "open" | "closed"; readonly owner?: string; readonly dueDate?: string }[],
  ): Snapshot =>
    ({
      clients: [{ id: "client-1", name: "Northwind Advisory", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "", archived: false }],
      engagements: [{ id: "eng-1", clientId: "client-1", name: "Engagement", objectives: "", status: "active" as const, archived: false }],
      projects: [],
      tasks: [],
      items: items.map((item) => ({
        clientId: "client-1",
        engagementId: "eng-1",
        projectId: undefined,
        context: "",
        archived: false,
        ...item,
      })) as unknown as Snapshot["items"],
      meetings: [],
    }) satisfies Snapshot;

  it("D1: omits both optional columns when no visible item carries one, and shows No work items after archiving", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      app.ticks.set(new Date(2028, 2, 1, 12, 0, 0));
      const northwind = await seedClient(app.store, "Northwind Advisory");
      const project = await app.store.createProject({ engagementId: northwind.engagementId, name: "Pricing review" });
      const item = await app.store.createItem({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        projectId: project.id,
        kind: "decision",
        title: "Draft the quarterly plan",
        state: "open",
      });
      assert.equal(item.id, "item-1");
      const body = (await send(app.origin, { path: "/items" })).body;
      const list = readCollection(body, "items");
      assert.deepEqual(list.columns.map((column) => column.label),
        ["Title", "Type", "Status", "Client"], "GET /items shows exactly the four applicable columns");
      assert.deepEqual(list.columns.filter((column) => column.href !== "").map((column) => [column.label, column.href, column.sort]),
        [["Title", "/items?sort=title", "ascending"], ["Client", "/items?sort=client", ""]],
        "only Title and Client sort");
      const row = list.row("item-1")!;
      assert.deepEqual(list.cellsOf(row).map((cell) => [cell.column, cell.text]), [
        ["Title", "Draft the quarterly plan"],
        ["Type", "Decision"],
        ["Status", "Open"],
        ["Client", "Northwind Advisory"],
      ]);
      assert.deepEqual(row.field("Type")!.glyph, "decision", "the Type cell draws the kind's own decorative glyph");
      for (const width of [1366, 390] as const) {
        for (const theme of ["light", "dark"] as const) {
          const seen = await list.observe(row, { width, theme });
          assert.ok(seen.pairs.every((pair) => pair.fits), `${width}/${theme}: every pair fits its record`);
          assert.ok(seen.horizontalFit, `${width}/${theme}: the table needs no sideways scroll`);
          assert.equal(seen.pairs.some((pair) => pair.column === "Owner" || pair.column === "Due date"), false,
            `${width}/${theme}: no optional cell is drawn`);
          assert.deepEqual(seen.pairs[0].links, [{ label: "Draft the quarterly plan", href: "/items/item-1" }]);
          assert.deepEqual(seen.pairs[3].links, [{ label: "Northwind Advisory", href: `/clients/${northwind.clientId}` }]);
        }
        const layout = (await list.observe(row, { width, theme: "light" })).rows[0]!;
        assert.deepEqual(layout.fields, [], `${width}: zero optional lines`);
        assert.deepEqual(layout.labels, [], `${width}: zero placeholder marks`);
      }
      const phone = (await list.observe(row, { width: 390, theme: "light" })).rows[0]!;
      assert.equal(phone.firstLine.leading, "Title");
      assert.equal(phone.firstLine.trailing, "Status");
      assert.equal(phone.firstLine.trailingText, "Open");
      assert.deepEqual(phone.firstLine.leadingLink, { label: "Draft the quarterly plan", href: "/items/item-1" });

      // Archiving the item's project leaves none visible: the table and its
      // sort controls give way to the revised copy and one Add work item link.
      await app.store.setArchived("project", project.id, true);
      const archived = (await send(app.origin, { path: "/items" })).body;
      const empty = readCollection(archived, "items");
      assert.equal(empty.empty, true, "the empty selection states its sentence");
      assert.equal(empty.guidance, "No work items", "the copy reads No work items");
      assert.equal(empty.table, undefined, "no table is drawn");
      assert.equal(empty.rows.length, 0, "no row is drawn");
      assert.deepEqual(empty.add, { label: "Add work item", href: "/new/work-item" });
      assert.equal(mainOf(archived).includes("Sort by"), false, "no sort controls stand over an empty selection");
    } finally {
      await app.close();
    }
  });

  it("D2: derives Owner and Due date independently, escapes the owner and reads the leap day in both presentations", async () => {
    const snapshot = enrichment([
      { id: "item-alpha", title: "Alpha", kind: "question", state: "open", owner: "Sam & Lee" },
      { id: "item-beta", title: "Beta", kind: "decision", state: "closed", owner: "   ", dueDate: "2028-02-29" },
      { id: "item-gamma", title: "Gamma", kind: "waiting", state: "open" },
    ]);
    const hidden = renderWorkspaceListPage("items", snapshot, NOW);
    const hiddenList = readCollection(hidden.html, "items");
    assert.deepEqual(hiddenList.columns.map((column) => column.label),
      ["Title", "Type", "Status", "Owner", "Client"], "a hidden closed record supplies no column");
    assert.deepEqual(hiddenList.ids, ["item-alpha", "item-gamma"], "the open records alone lead the table");
    const page = renderWorkspaceListPage("items", snapshot, NOW, undefined, { showDone: false, showClosed: true });
    const main = mainOf(page.html);
    const list = readCollection(page.html, "items");
    assert.deepEqual(list.columns.map((column) => column.label),
      ["Title", "Type", "Status", "Owner", "Due date", "Client"]);
    assert.deepEqual(list.ids, ["item-alpha", "item-gamma"],
      "the open records lead the table in selector order");
    assert.deepEqual(list.historyIds, ["item-beta"], "the revealed closed record is drawn in its own period table");
    const rowOf = (id: string) => list.historyRow(id) ?? list.row(id)!;
    assert.deepEqual(list.columns.map((column) => column.href), ["/items?sort=title", "", "", "", "", "/items?sort=client"],
      "Owner and Due date offer no sort link, so only Title and Client sort");
    assert.deepEqual(list.columns.map((column) => column.sort || "-"), ["ascending", "-", "-", "-", "-", "-"]);
    const triple = (id: string) => {
      const cells = list.cellsOf(rowOf(id));
      return [cells[0], cells[3], cells[4]].map((cell) => cell.text);
    };
    assert.deepEqual(triple("item-alpha"), ["Alpha", "Sam & Lee", ""], "Alpha carries its owner and a blank due date");
    assert.deepEqual(triple("item-beta"), ["Beta", "", "Tue 29 Feb 2028"], "Beta's blank owner stays blank and its leap day reads out");
    assert.deepEqual(triple("item-gamma"), ["Gamma", "", ""], "Gamma has neither optional value");
    assert.ok(main.includes("Sam &amp; Lee"), "the owner is escaped in the markup");
    assert.deepEqual(rowOf("item-beta").datetime, "2028-02-29", "Beta's stored day is its own");
    assert.deepEqual((await list.observe(rowOf("item-beta"), { width: 1366, theme: "light" })).pairs[4].links, [],
      "an item's outcome date carries no task deadline badge");
    assert.deepEqual(rowOf("item-beta").field("Due date")!.marks, [], "a populated date carries no missing mark");
    assert.deepEqual(rowOf("item-beta").field("Status")!.text, "Closed", "the revealed row keeps its Closed badge");
    assert.equal(rowOf("item-beta").field("Status")!.markup.includes('data-tone="'), true,
      "the Closed badge keeps its tone");
    assert.deepEqual(rowOf("item-gamma").field("Owner")!.marks, [], "an aligned blank carries no missing mark");
    assert.equal(rowOf("item-gamma").field("Owner")!.text, "", "the aligned blank reads as no words");

    for (const width of [1366, 390] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const id of ["item-alpha", "item-beta", "item-gamma"]) {
          const observed = rowOf(id);
          const seen = await list.observe(observed, { width, theme });
          // The revealed closed row is the last row in the observed document.
          const layout: CollectionObservation["rows"][number] = seen.rows[list.ids.indexOf(id)] ?? seen.rows[seen.rows.length - 1]!;
          assert.ok(seen.pairs.every((pair) => pair.fits), `${width}/${theme} ${id}: every pair fits`);
          assert.ok(seen.horizontalFit, `${width}/${theme} ${id}: no sideways scroll`);
          const optional = seen.pairs.filter((pair) => pair.column === "Owner" || pair.column === "Due date");
          const expected = width !== 390
            ? []
            : id === "item-alpha"
              ? [["Owner", "Sam & Lee"]]
              : id === "item-beta"
                ? [["Due date", "Tue 29 Feb 2028"]]
                : [];
          assert.deepEqual(optional.map((pair) => [pair.column, pair.value]), [
            ["Owner", id === "item-alpha" ? "Sam & Lee" : ""],
            ["Due date", id === "item-beta" ? "Tue 29 Feb 2028" : ""],
          ], `${width}/${theme} ${id}: the retained optional cells keep their aligned blanks`);
          assert.deepEqual(layout.fields.map((field) => [field.label, field.value]), expected,
            `${width}/${theme} ${id}: only populated optional lines are shown on a phone`);
          assert.deepEqual(layout.labels, expected.map(([label]) => label),
            `${width}/${theme} ${id}: the phone words no label for a blank value`);
          assert.deepEqual(seen.pairs[0].links, [{ label: rowOf(id).title, href: `/items/${id}` }]);
          assert.deepEqual(seen.pairs[seen.pairs.length - 1].links,
            [{ label: "Northwind Advisory", href: "/clients/client-1" }]);
        }
      }
    }
    // At 390 px each record's own optional line stands in the order of the
    // desktop headings, and Beta's date is the day the store supplied.
    const phoneRows = (await list.observe(list.row("item-alpha")!, { width: 390, theme: "light" })).rows;
    assert.deepEqual(phoneRows.map((one) => one.fields.map((field) => field.label)),
      [["Owner"], [], ["Due date"]], "only Alpha and Beta carry an optional line at 390 px");
    assert.deepEqual(phoneRows[2]!.fields.map((field) => field.value), ["Tue 29 Feb 2028"]);
    const alphaPhone = phoneRows[0]!;
    assert.deepEqual(alphaPhone.fields.map((field) => field.value), ["Sam & Lee"]);

    // With Beta archived the sole contributor of a date is gone: the desktop
    // headings drop Due date while Owner stays, and Alpha keeps its owner.
    const archived = renderWorkspaceListPage(
      "items",
      { ...snapshot, items: snapshot.items.map((item) => (item.id === "item-beta" ? { ...item, archived: true } : item)) },
      NOW,
      undefined,
      { showDone: false, showClosed: true },
    );
    const after = readCollection(archived.html, "items");
    assert.deepEqual(after.columns.map((column) => column.label), ["Title", "Type", "Status", "Owner", "Client"]);
    assert.deepEqual(after.cellsOf(after.row("item-alpha")!).map((cell) => cell.text),
      ["Alpha", "Question", "Open", "Sam & Lee", "Northwind Advisory"], "Alpha retains its owner");
    assert.deepEqual(after.cellsOf(after.row("item-gamma")!).map((cell) => cell.text),
      ["Gamma", "Waiting", "Open", "", "Northwind Advisory"], "the retained Owner cell aligns a blank");
    assert.deepEqual(after.row("item-beta"), undefined, "Beta is archived out of the list");

    // Every kind draws its own decorative glyph, hidden and unfocusable.
    const kinds = enrichment([
      { id: "k-q", title: "Q", kind: "question", state: "open" },
      { id: "k-d", title: "D", kind: "decision", state: "open" },
      { id: "k-c", title: "C", kind: "commitment", state: "open" },
      { id: "k-b", title: "B", kind: "blocker", state: "open" },
      { id: "k-w", title: "W", kind: "waiting", state: "open" },
      { id: "k-f", title: "F", kind: "follow_up", state: "open" },
    ]);
    const glyphs = readCollection(renderWorkspaceListPage("items", kinds, NOW).html, "items");
    assert.deepEqual(
      [...glyphs.rows.map((row) => [row.kind, row.field("Type")!.glyph])].sort((a, b) => a[0]!.localeCompare(b[0]!)),
      [["Blocker", "blocker"], ["Commitment", "commitment"], ["Decision", "decision"], ["Follow-up", "arrow"],
        ["Question", "question"], ["Waiting", "clock"]], "each kind names its own decorative glyph");
  });
});

// ---------------------------------------------------------------------------
// The example workspace at both widths and themes: reading titles, distinct
// from the creation actions and from the client reference
// ---------------------------------------------------------------------------

describe("workspace lists: the example workspace's reading titles", () => {
  it("reads each record title apart from its Add action and its Client link at 390 and 1366 px", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      app.ticks.set(new Date(2026, 11, 5, 12, 0, 0));
      const northwind = await seedClient(app.store, "Northwind Advisory");
      assert.equal(northwind.clientId, "client-1", "the client takes the first id");
      const project = await app.store.createProject({ engagementId: northwind.engagementId, name: "Pricing review" });
      assert.equal(project.id, "project-1", "the project takes the first id");
      await app.store.createTask({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        projectId: project.id,
        title: "Draft the quarterly plan",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-02",
      });
      const item = await app.store.createItem({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        projectId: project.id,
        kind: "decision",
        title: "Decide on the regional split",
        state: "open",
      });
      assert.equal(item.id, "item-1", "the work item takes the first id");
      const meeting = await app.store.createMeeting({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        projectId: project.id,
        title: "Weekly check-in",
        date: "2026-12-03",
      });
      assert.equal(meeting.id, "meeting-1", "the meeting takes the first id");

      const itemsBody = (await send(app.origin, { path: "/items" })).body;
      const items = readCollection(itemsBody, "items");
      const itemRow = items.row("item-1")!;
      const itemTitle = itemRow.titleElement;
      const itemAction = items.actionElement;
      assert.ok(itemTitle !== undefined, "the work item's title is one anchor");
      assert.ok(itemAction !== undefined, "the collection offers one creation control");
      assert.equal(visibleText(itemAction), "Add work item");
      assert.equal(itemAction.href, "/new/work-item");
      assert.deepEqual(itemRow.field("Title")?.links, [
        { label: "Decide on the regional split", href: "/items/item-1" },
      ]);

      const meetingsBody = (await send(app.origin, { path: "/meetings" })).body;
      const meetings = readCollection(meetingsBody, "meetings");
      const meetingRow = meetings.row("meeting-1")!;
      const meetingTitle = meetingRow.titleElement;
      const meetingAction = meetings.actionElement;
      const clientLink = meetingRow.field("Client")?.links[0];
      assert.ok(meetingTitle !== undefined && meetingAction !== undefined);
      assert.equal(visibleText(meetingAction), "Add meeting");
      assert.equal(meetingAction.href, "/new/meeting");
      assert.deepEqual(clientLink, { label: "Northwind Advisory", href: "/clients/client-1" });

      const itemTitleSelector = "[data-record-id='item-1'] [data-field-value='Title'] a";
      const itemActionSelector = "[data-collection-action='items'] a";
      const meetingTitleSelector = "[data-record-id='meeting-1'] [data-field-value='Title'] a";
      const meetingActionSelector = "[data-collection-action='meetings'] a";
      const meetingClientSelector = "[data-record-id='meeting-1'] [data-field-value='Client'] a";
      for (const width of [390, 1366] as const) {
        for (const theme of ["light", "dark"] as const) {
          const options: PageOptions = { width, theme };
          await browserFixture.withPage({ html: itemsBody }, options, async (view: BrowserPage) => {
            const pair = await observePair(
              view,
              view.locator(itemTitleSelector),
              view.locator(itemActionSelector),
              `items ${width}/${theme}`,
            );
            assert.ok(pair.titleReads, `${width}/${theme}: the item title takes the body ink at title weight`);
            assert.ok(pair.distinct, `${width}/${theme}: the item title and Add work item are told apart`);
            assert.ok(recognisableAction(pair.action), `${width}/${theme}: Add work item reads as an action`);
            const visited = await visitedPresentation(
              browserFixture,
              { html: itemsBody },
              options,
              (page) => page.locator(itemTitleSelector),
              `items title ${width}/${theme}`,
            );
            assert.ok(visited.readsAsTitle, `${width}/${theme}: the visited item title keeps the body ink`);
          });
          await browserFixture.withPage({ html: meetingsBody }, options, async (view: BrowserPage) => {
            const pair = await observePair(
              view,
              view.locator(meetingTitleSelector),
              view.locator(meetingActionSelector),
              `meetings ${width}/${theme}`,
            );
            assert.ok(pair.titleReads, `${width}/${theme}: the meeting title is the row's reading text`);
            assert.ok(pair.distinct, `${width}/${theme}: the meeting title and Add meeting are told apart`);
            const visited = await visitedPresentation(
              browserFixture,
              { html: meetingsBody },
              options,
              (page) => page.locator(meetingTitleSelector),
              `meeting title ${width}/${theme}`,
            );
            assert.ok(visited.readsAsTitle, `${width}/${theme}: the visited meeting title keeps the body ink`);
            const titleReading = await livePresentation(view.locator(meetingTitleSelector), "meeting title");
            const clientReading = await livePresentation(view.locator(meetingClientSelector), "meeting client");
            assert.ok(presentationsDistinct(titleReading, clientReading),
              `${width}/${theme}: the meeting title is distinct from its Client reference`);
            assert.notEqual(Number(clientReading.weight), Number(titleReading.weight),
              `${width}/${theme}: the client reference keeps its regular weight`);
          });
        }
      }
      // Both titles still answer hover and keyboard focus with the shared cues.
      for (const [body, titleSelector] of [
        [itemsBody, itemTitleSelector],
        [meetingsBody, meetingTitleSelector],
      ] as const) {
        await browserFixture.withPage({ html: body }, { width: 1366, theme: "light" }, async (view: BrowserPage) => {
          const title: Locator = view.locator(titleSelector);
          const rest = await livePresentation(title, "title at rest");
          const hovered = await hoverStyle(view, title, ["color"]);
          assert.notEqual(hovered["color"], rest.colour, "a hovered title takes the shared hover colour");
          const focused = await focusedStyle(
            view,
            title,
            ["outline-style", "outline-width"],
            "title keyboard focus",
          );
          assert.equal(focused["outline-style"], "solid", "a focused title keeps the visible focus ring");
          assert.equal(focused["outline-width"], "3px", "the focus ring is 3 px wide");
        });
      }
      assert.equal((await send(app.origin, { path: "/items/item-1" })).status, 200, "the item title opens its record");
      assert.equal((await send(app.origin, { path: "/meetings/meeting-1" })).status, 200, "the meeting title opens its record");
      assert.equal((await send(app.origin, { path: "/clients/client-1" })).status, 200, "the client reference opens the client");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The Tasks List at 390 px: the sort group above the cards and the card's own
// first line and three labelled fields (D1 and D3)
// ---------------------------------------------------------------------------

describe("workspace lists: the Tasks List at 390 px", () => {
  it("labels one Sort by group and keeps each card to a first-line pair and three fields", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      // D3's local day: 2028-03-01, so a 2028-02-29 due date reads Overdue.
      app.ticks.set(new Date(2028, 2, 1, 12, 0, 0));
      const northwind = await seedClient(app.store, "Northwind Advisory");
      const task = await app.store.createTask({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        title: "Draft the quarterly plan",
        owner: "Sam Rivera",
        dueDate: "2028-02-29",
        status: "open",
      });
      const reply = await send(app.origin, { path: "/tasks" });
      assert.equal(reply.status, 200, "GET /tasks answers");
      assert.equal(readRadioGroup(new Page(reply.body), "Task view")?.selected, "list", "GET /tasks opens List");
      const list = readCollection(reply.body, "tasks");
      assert.equal(list.ids.length, 1, "one dated task is drawn");
      const row = list.row(task.id)!;
      assert.deepEqual({ label: row.title, href: row.href },
        { label: "Draft the quarterly plan", href: `/tasks/${task.id}` },
        "D3: the linked title is the record's own");
      for (const theme of ["light", "dark"] as const) {
        const seen = await list.observe(row, { width: 390, theme });
        // D1: one Sort by group, its three controls in column order, the
        // default due date worded ascending and the cards directly below it.
        assert.equal(seen.sortLabel?.visible, true, `${theme}: one visible Sort by label above the cards`);
        assert.equal(seen.sortLabel?.text, "Sort by", `${theme}: the group is labelled Sort by`);
        assert.deepEqual(seen.sortLinks.map((one) => [one.label, one.href, one.visible, one.reachable]),
          [
            ["Title", "/tasks?sort=title", true, true],
            ["Due date", "/tasks?sort=date", true, true],
            ["Client", "/tasks?sort=client", true, true],
          ],
          `${theme}: Title, Due date and Client are the only visible, reachable controls`);
        assert.deepEqual(seen.sortLinks.filter((one) => one.sort !== "").map((one) => [one.label, one.sort]),
          [["Due date", "ascending"]], `${theme}: Due date is the one ascending key`);
        assert.deepEqual(seen.sortLinks.filter((one) => one.directionShown).map((one) => [one.label, one.direction]),
          [["Due date", "ascending"]], `${theme}: the ascending direction is worded beside Due date`);
        // No other visible Title, Due date or Client link sits above the cards:
        // the three controls are the whole of the sort group.
        assert.equal(seen.sortLinks.length, 3, `${theme}: the sort group holds exactly three controls`);
        // D3: the first line pairs the linked title with the written status,
        // then exactly three labelled fields follow in reading order.
        const layout = seen.rows[0]!;
        assert.deepEqual(layout.firstLine.leading, "Title", `${theme}: the linked title leads the first line`);
        assert.deepEqual(layout.firstLine.trailing, "Status", `${theme}: the written status trails the same line`);
        assert.deepEqual(layout.firstLine.leadingLink,
          { label: "Draft the quarterly plan", href: `/tasks/${task.id}` },
          `${theme}: the left of the first line is the record's own link`);
        assert.equal(layout.firstLine.trailingText, "Open", `${theme}: the right of the first line reads Open`);
        assert.deepEqual(layout.fields.map((field) => [field.label, field.value]),
          [
            ["Owner", "Sam Rivera"],
            ["Due date", "Tue 29 Feb 2028 Overdue"],
            ["Client", "Northwind Advisory"],
          ],
          `${theme}: Owner, Due date and Client follow the pair, in that order`);
        assert.deepEqual(layout.fields[2].links,
          [{ label: "Northwind Advisory", href: `/clients/${northwind.clientId}` }],
          `${theme}: the Client field is the client link`);
        assert.deepEqual(layout.labels, ["Owner", "Due date", "Client"],
          `${theme}: each of the three labels appears once within the card`);
        assert.deepEqual(layout.tracks.length >= 2, true, `${theme}: the card keeps two grid tracks`);
        assert.deepEqual(seen.pairs.every((one) => one.fits), true,
          `${theme}: every pair fits the card without a sideways scroll`);
        assert.equal(seen.horizontalFit, true, `${theme}: the table needs no sideways scroll`);
      }
      const detail = await send(app.origin, { path: row.href });
      assert.equal(detail.status, 200, "the linked title opens the record");
      // The title's status symbol stays visible beside the linked title on a
      // phone, and the decoration stays outside the accessible name: the title
      // link is the one thing focus reaches, and the symbol takes no focus.
      for (const theme of ["light", "dark"] as const) {
        await browserFixture.withPage({ html: reply.body }, { width: 390, theme }, async (view: BrowserPage) => {
          const value = view.locator(`[data-panel="task-list"] [data-record-id="${task.id}"] [data-field-value="Title"]`);
          const symbol = value.locator("[data-icon]");
          assert.equal(await symbol.count(), 1, `${theme}: the title draws one status symbol`);
          assert.equal(await symbol.first().isVisible(), true, `${theme}: the status symbol stays visible at 390 px`);
          const box = await symbol.first().boundingBox();
          assert.ok(box !== null && box.width > 0 && box.height > 0, `${theme}: the status symbol has nonzero bounds`);
          assert.equal(await symbol.first().getAttribute("aria-hidden"), "true",
            `${theme}: the status symbol is hidden from assistive technology`);
          const anchor = value.locator("a").first();
          const anchorBox = await anchor.boundingBox();
          assert.ok(anchorBox !== null && box !== null && box.x + box.width <= anchorBox.x + 0.5,
            `${theme}: the status symbol sits before the linked title`);
          const name = await anchor.evaluate((element) => (element.textContent ?? "").trim());
          assert.equal(name, "Draft the quarterly plan", `${theme}: the link's accessible name is the title alone`);
        });
      }
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The composed Tasks document: two views at both entry URLs
// ---------------------------------------------------------------------------

describe("workspace lists: the composed Tasks document", () => {
  it("serves one Tasks document at both entry URLs with the entry's own initial choice", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Northwind Advisory");
      const task = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Draft the quarterly plan",
        owner: "Sam Rivera",
        dueDate: "2028-02-29",
      });
      for (const [path, choice] of [["/tasks", "list"], ["/kanban", "board"]] as const) {
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, `${path}: ${reply.body}`);
        // The entry URL decides the introduction: the List entry keeps the
        // illustrated Tasks header, the Board entry opens on the compact Kanban
        // one. Each holds the page's one heading and one counted summary.
        const entry = choice === "list" ? "Tasks" : "Kanban";
        assert.deepEqual(headingsOf(reply.body), [entry], `${path} has the one ${entry} heading`);
        const page = new Page(reply.body);
        // Both entries open on the same illustrated heading: the one heading and
        // its counted summary on the left, one decorative artwork beside them.
        const intro = page.withAttr("data-tasks-intro")[0] ?? page.withAttr("data-tasks-hero")[0];
        assert.ok(intro !== undefined, `${path} opens on its own introduction`);
        assert.equal(visibleText(page.descendants(intro).find((one) => one.tag === "h1")), entry,
          `${path} heads its introduction with ${entry}`);
        const summary = page.within(intro, "data-field").find((one) => attrOf(one, "data-field") === "summary");
        assert.equal(visibleText(summary), "1 task across 1 client", `${path} counts one task across one client`);
        const artwork = page.within(intro, "data-tasks-illustration");
        assert.equal(artwork.length, 1, `${path} pairs the heading with the one illustration`);
        assert.ok(page.elements.indexOf(summary!) < page.elements.indexOf(artwork[0]!),
          `${path} reads heading and count before the artwork beside them`);
        // The switch and the document's one Add task share one control row. The
        // List entry draws that row under its heading; the Board entry keeps it
        // inside the same introduction as the heading.
        const toolbar = page.withAttr("data-tasks-toolbar")[0];
        assert.ok(toolbar !== undefined, `${path} draws the shared control row`);
        assert.deepEqual(page.links(toolbar).map((anchor) => [visibleText(anchor), anchor.href]),
          [["Add task", "/new/task"]], `${path} puts its sole creation action in the control row`);
        const introAt = page.elements.indexOf(intro);
        const toolbarAt = page.elements.indexOf(toolbar!);
        assert.ok(toolbarAt > introAt, `${path} follows the heading group with the controls`);
        const region = page.withAttr("data-tasks-panels")[0];
        assert.ok(region !== undefined && toolbarAt < page.elements.indexOf(region),
          `${path} draws the controls above its two panels`);
        if (choice === "board") {
          assert.ok(page.inside(toolbar!, "data-tasks-intro"),
            `${path} keeps the controls inside its own introduction`);
          assert.deepEqual(page.links(intro).map((anchor) => anchor.href), ["/new/task"],
            `${path} offers the one creation destination inside the introduction`);
        } else {
          assert.deepEqual(page.links(intro).map((anchor) => anchor.href), [],
            `${path} keeps Add task beside the switch, out of the heading group`);
        }
        const group = readRadioGroup(page, "Task view");
        assert.ok(group !== undefined, `${path} offers the named Task view switch`);
        assert.equal(group!.name, "task-view", `${path} names one radio group`);
        assert.deepEqual(group!.choices.map((one) => one.label), ["List", "Board"],
          `${path} labels both choices visibly`);
        assert.equal(group!.selected, choice, `${path} selects ${choice} on arrival`);
        // Each choice controls its own labelled panel, and both panels are drawn
        // in the same document so switching never changes the address.
        const panels = controlledPanels(page, group!);
        assert.deepEqual(panels.map((one) => one.id), ["task-list", "task-board"],
          `${path} associates each choice with its own panel`);
        const list = readCollection(reply.body, "tasks");
        assert.deepEqual(list.ids, [task.id], `${path} draws the task in the list panel`);
        // D1 and D2: the row's two links are read independently, each in its own
        // field, and both open the record they name. The title is the primary
        // record; the client is the separate, secondary reference beside it.
        const listRow = list.row(task.id)!;
        assert.equal(listRow.id, task.id, `${path} identifies the row by its stored id`);
        assert.deepEqual(listRow.field("Title")!.links, [
          { label: "Draft the quarterly plan", href: `/tasks/${task.id}` },
        ], `${path} links the task title to its own record`);
        assert.deepEqual(listRow.field("Client")!.links, [
          { label: "Northwind Advisory", href: `/clients/${a.clientId}` },
        ], `${path} links the client name separately to the client record`);
        for (const [label, href] of [
          [listRow.field("Title")!.links[0], `/tasks/${task.id}`],
          [listRow.field("Client")!.links[0], `/clients/${a.clientId}`],
        ] as const) {
          const followed = await send(app.origin, { path: label.href });
          assert.equal(followed.status, 200, `${path}: ${label.label} opens ${href}`);
        }
        // Add task stays its own action, distinct from both row links.
        assert.equal(list.add?.href, "/new/task", `${path} keeps Add task as the collection action`);
        const board = readKanban(reply.body);
        assert.deepEqual(board.lanes.map((lane) => lane.count), [1, 0, 0],
          `${path} draws the same task in the board's three active lanes`);
        assert.equal(board.picker, "Scope: All work", `${path} keeps the closed scope picker`);
        // D2: on the closed card face the title is the readable record and the
        // client name is its own link, both reaching their records.
        const openLane = board.lanes.find((lane) => lane.kind === "open")!;
        assert.deepEqual(openLane.cards.map((one) => one.id), [task.id],
          `${path} places the task in the Open lane`);
        const card = openLane.cards[0];
        assert.equal(card.title, "Draft the quarterly plan", `${path} shows the task title on the face`);
        assert.equal(card.href, `/tasks/${task.id}`, `${path} links the face title to the task`);
        assert.equal(card.client, "Northwind Advisory", `${path} shows the client name on the face`);
        assert.equal(card.clientHref, `/clients/${a.clientId}`, `${path} links the face client to the client record`);
        assert.deepEqual(card.faceHrefs, [`/tasks/${task.id}`, `/clients/${a.clientId}`],
          `${path} puts exactly the title and the client on the closed face`);
        for (const [href, name] of [
          [card.href, "the card title"],
          [card.clientHref, "the card's client name"],
        ] as const) {
          const followed = await send(app.origin, { path: href });
          assert.equal(followed.status, 200, `${path}: ${name} opens ${href}`);
        }
        assert.deepEqual([...card.facts.keys()], ["client", "engagement", "project", "owner", "due-date"],
          `${path} discloses its five ancestry facts on the same card`);
        assert.equal(card.factLinks.get("client"), `/clients/${a.clientId}`,
          `${path} points the disclosed client fact at the same record`);
        assert.equal(card.options?.name, "Task options for Draft the quarterly plan",
          `${path} names the options disclosure for the task`);
        assert.equal(card.move?.action, `/tasks/${task.id}/move`, `${path} keeps the card's own move form`);
        assert.equal(card.move?.submit, "Move", `${path} keeps the Move control`);
        // One heading, one summary, one switch: the same document at both URLs,
        // differing only in the checked choice and in which entry the creation
        // action sits in.
        const main = page.elements.find((one) => one.tag === "main");
        assert.equal(page.descendants(main).filter((one) => one.tag === "h1").length, 1,
          `${path} has one page heading`);
        assert.deepEqual(page.links(main).filter((anchor) => visibleText(anchor) === "Add task")
          .map((anchor) => anchor.href), ["/new/task"], `${path} offers exactly one Add task`);
        assert.equal(board.addTask, "/new/task", `${path} keeps one Add task`);
        assert.equal(board.addTaskLabel, "Add task");
        assert.equal(board.addTaskInIntroduction, choice === "board",
          `${path} places Add task in the ${choice === "board" ? "introduction" : "toolbar"}`);
      }
    } finally {
      await app.close();
    }
  });

  it("keeps the switch, heading, summary and Add task in an empty workspace", async () => {
    const app = await running(undefined, {});
    try {
      for (const path of ["/tasks", "/kanban"]) {
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, path);
        const page = new Page(reply.body);
        const group = readRadioGroup(page, "Task view");
        assert.ok(group !== undefined, `${path} offers the switch with nothing to show`);
        const list = readCollection(reply.body, "tasks");
        assert.equal(list.guidance, "No tasks in this workspace yet.", `${path} keeps the empty sentence`);
        const board = readKanban(reply.body);
        assert.deepEqual(board.lanes.map((lane) => lane.count), [0, 0, 0],
          `${path} still counts three empty active lanes`);
        assert.equal(board.showDone?.count, "0", `${path} counts no finished task`);
        assert.equal(board.showDone?.enabled, false, `${path} opens with Show done off`);
        // The illustrated heading, its counted summary and the shared control row
        // stay in the document with nothing to show.
        const intro = page.withAttr("data-tasks-intro")[0] ?? page.withAttr("data-tasks-hero")[0];
        assert.ok(intro !== undefined, `${path} keeps its heading group`);
        assert.equal(visibleText(page.within(intro, "data-field").find((one) => attrOf(one, "data-field") === "summary")),
          "0 tasks across 0 clients", `${path} counts nothing across no client`);
        assert.equal(page.within(intro, "data-tasks-illustration").length, 1, `${path} keeps its artwork`);
        const toolbar = page.withAttr("data-tasks-toolbar")[0];
        assert.ok(toolbar !== undefined, `${path} keeps its control row`);
        assert.deepEqual(page.links(toolbar).map((anchor) => anchor.href), ["/new/task"],
          `${path} still offers its one Add task in the control row`);
      }
    } finally {
      await app.close();
    }
  });

  it("keeps the completed-task sentence and done count without the example when Show done is off", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Northwind Advisory");
      await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Finished the quarterly plan",
        status: "done",
        dueDate: "2028-02-29",
      });
      const reply = await send(app.origin, { path: "/tasks" });
      assert.equal(reply.status, 200, reply.body);
      const collection = readCollection(reply.body, "tasks");
      assert.equal(collection.guidance, "No open tasks.", "a workspace of done tasks states the open-empty sentence");
      assert.equal(collection.empty, true, "the hidden done task leaves the List without a table");
      assert.deepEqual(collection.rows, [], "the hidden done task draws no row");
      const page = new Page(reply.body);
      assert.equal(page.withAttr("data-task-example").length, 0,
        "the example belongs to a genuinely empty selection, not to a hidden completed task");
      const board = readKanban(reply.body);
      assert.equal(board.showDone?.count, "1", "the switch counts the one done task");
      assert.equal(board.showDone?.enabled, false, "Show done opens off");
    } finally {
      await app.close();
    }
  });

  it("shows one example in the List panel and none in the board through the native view switch", async () => {
    const app = await running(undefined, {});
    try {
      const before = app.store.snapshot();
      await browserFixture.withPage({ origin: app.origin, path: "/kanban" }, { width: 1366, theme: "light" }, async (view: BrowserPage) => {
        const listChoice = view.locator('[data-view="list"]');
        const boardChoice = view.locator('[data-view="board"]');
        const listPanel = view.locator('[data-panel="task-list"]');
        const boardPanel = view.locator('[data-panel="task-board"]');
        const examples = view.locator("[data-task-example]");
        const visibleExamples = async (): Promise<number> =>
          (await examples.all()).reduce(async (carried, one) => {
            const count = await carried;
            return count + ((await one.isVisible()) ? 1 : 0);
          }, Promise.resolve(0));
        const read = async (): Promise<{ readonly board: ReturnType<typeof readKanban>; readonly list: ReturnType<typeof readCollection> }> => ({
          board: readKanban(await view.content()),
          list: readCollection(await view.content(), "tasks"),
        });
        // D3: the Board entry opens on Board with three named zero-count lanes
        // and no example card anywhere in the visible board.
        assert.equal(await view.locator("#view-board").isChecked(), true, "the Board entry arrives on Board");
        assert.equal(await boardPanel.isVisible(), true, "the board panel shows");
        assert.equal(await listPanel.isVisible(), false, "the List panel is hidden on arrival");
        assert.equal(await visibleExamples(), 0, "the empty board shows no example card");
        const arrival = await read();
        assert.deepEqual(
          arrival.board.lanes.map((lane) => [lane.name, lane.count]),
          [["Open", 0], ["In progress", 0], ["Waiting", 0]],
          "the board names its three lanes with zero counts",
        );
        // Selecting List shows the empty sentence and the single example.
        await listChoice.click();
        assert.equal(await listPanel.isVisible(), true, "selecting List shows the List panel");
        assert.equal(await boardPanel.isVisible(), false, "the board panel hides behind the List choice");
        assert.equal(await visibleExamples(), 1, "the List panel shows exactly one example card");
        const selected = await read();
        assert.equal(selected.list.guidance, "No tasks in this workspace yet.", "the List states the empty sentence");
        const page = new Page(await view.content());
        assert.deepEqual(
          page.within(page.having("data-panel", "task-list")[0], "data-task-example-title").map((one) => visibleText(one)),
          ["Prepare the quarterly review"],
          "the List shows the one example title",
        );
        assert.equal(visibleText(page.first(page.withAttr("data-task-example")[0], "data-task-example-note-count")), "3",
          "the example counts its three notes");
        // Selecting Board and List again returns to the same single example.
        await boardChoice.click();
        assert.equal(await boardPanel.isVisible(), true, "the board shows again");
        assert.equal(await visibleExamples(), 0, "the board still holds no example card");
        await listChoice.click();
        assert.equal(await listPanel.isVisible(), true, "the List shows again");
        assert.equal(await visibleExamples(), 1, "the same single example card returns");
        const again = await read();
        assert.equal(again.list.guidance, "No tasks in this workspace yet.", "the empty sentence stays");
        assert.equal(again.board.showDone?.count, "0", "the switch counts no finished task");
        assert.equal(again.board.showDone?.enabled, false, "the switch is off");
        assert.equal(again.board.showDone?.label, "Show done 0", "the switch words its count");
        const settled = new Page(await view.content());
        const toolbar = settled.withAttr("data-tasks-toolbar")[0];
        assert.deepEqual(settled.links(toolbar).map((anchor) => [visibleText(anchor), anchor.href]),
          [["Add task", "/new/task"]], "the control row keeps its one Add task link");
        assert.equal(settled.links(settled.withAttr("data-task-example")[0]).length, 0,
          "the example adds no link of its own");
        assert.equal(settled.links(settled.elements.find((one) => one.tag === "main"))
          .filter((anchor) => visibleText(anchor) === "Add task").length, 1, "Add task is the page's one creation link");
      });
      assert.deepEqual(app.store.snapshot(), before, "the workspace stays empty throughout");
    } finally {
      await app.close();
    }
  });

  it("opens sorted List from the board entry's own sort links", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Alpha client");
      const b = await seedClient(app.store, "Beta client");
      await app.store.createTask({ clientId: b.clientId, engagementId: b.engagementId, title: "Alpha", dueDate: "2028-03-10" });
      await app.store.createTask({ clientId: a.clientId, engagementId: a.engagementId, title: "Beta", dueDate: "2028-02-20" });
      const reply = await send(app.origin, { path: "/kanban" });
      const page = new Page(reply.body);
      const group = readRadioGroup(page, "Task view")!;
      assert.equal(group.selected, "board", "the board entry arrives on Board");
      const list = readCollection(reply.body, "tasks");
      assert.deepEqual(list.columns.map((column) => column.href),
        ["", "", "", "", ""],
        "the five plain headings carry no sort link of their own");
      const entryGroup = tasksSortGroupOf(reply.body);
      assert.deepEqual(entryGroup.fields.map((one) => [one.label, one.href]),
        [
          ["Title", "/tasks?sort=title"],
          ["Due date", "/tasks?sort=date"],
          ["Client", "/tasks?sort=client"],
        ],
        "the list panel's independent group supplies absolute /tasks destinations");
      // From the board entry's own List panel, each displayed control is
      // followed by its served href, and each destination opens List with its
      // chosen key ascending, its sole marked header and its ordered cards.
      const boardList = readCollection(reply.body, "tasks");
      const controls = (await boardList.observe(boardList.rows[0]!, { width: 390, theme: "light" })).sortLinks;
      for (const [label, order, key] of [
        ["Title", ["Alpha", "Beta"], "title"],
        ["Due date", ["Beta", "Alpha"], "date"],
        ["Client", ["Beta", "Alpha"], "client"],
      ] as const) {
        const control = controls.find((one) => one.label === label)!;
        assert.equal(control.href, `/tasks?sort=${key}`, `the board's List panel offers ${label} at ${control.href}`);
        const sorted = await send(app.origin, { path: control.href });
        assert.equal(sorted.status, 200, control.href);
        const sortedGroup = readRadioGroup(new Page(sorted.body), "Task view")!;
        assert.equal(sortedGroup.selected, "list", `${control.href} opens List`);
        const collection = readCollection(sorted.body, "tasks");
        assert.deepEqual(collection.rows.map((row) => row.title), [...order], `${control.href} orders its rows`);
        const seen = await collection.observe(collection.rows[0]!, { width: 390, theme: "light" });
        assert.deepEqual(seen.sortLinks.filter((one) => one.sort !== "").map((one) => [one.label, one.sort]),
          [[label, "ascending"]], `${control.href} marks only its own header, ascending`);
        assert.deepEqual(seen.sortLinks.filter((one) => one.directionShown).map((one) => one.direction),
          ["ascending"], `${control.href} words the direction once`);
      }
    } finally {
      await app.close();
    }
  });

  // D1: each stored status draws its own status symbol beside the linked title,
  // in the List on both entry URLs and after a re-sort, with the written status
  // badge beside it. The four symbols are distinguished by the shape actually
  // drawn in Chromium, not by their markup: a hollow ring, a right-half-filled
  // ring, two separated pause bars inside a ring and a filled disk with a tick.
  it("draws one status-specific symbol before each linked title at both entry URLs and under a re-sort", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      // The reference day that reproduces the example rows' attention badges.
      app.ticks.set(new Date(2026, 11, 18, 12, 0, 0));
      const northwind = await seedClient(app.store, "Northwind Advisory");
      const examples = [
        {
          title: "Draft the quarterly plan",
          status: "open" as const,
          dueDate: "2026-12-16",
          priority: "low" as const,
          glyph: "circle",
          badge: "Open",
          due: "Wed 16 Dec 2026 Overdue",
        },
        {
          title: "Confirm the workshop agenda",
          status: "in_progress" as const,
          dueDate: "2026-12-18",
          priority: "normal" as const,
          glyph: "circle-half",
          badge: "In progress",
          due: "Fri 18 Dec 2026 Due soon",
        },
        {
          title: "Wait for the signed scope",
          status: "waiting" as const,
          dueDate: "2026-12-21",
          priority: "high" as const,
          glyph: "pause",
          badge: "Waiting",
          due: "Mon 21 Dec 2026 Due soon",
        },
        {
          title: "Prepare the year-end review",
          status: "done" as const,
          dueDate: "2027-01-17",
          priority: "low" as const,
          glyph: "circle-check",
          badge: "Done",
          due: "Sun 17 Jan 2027",
        },
      ];
      const stored: { readonly id: string; readonly index: number }[] = [];
      for (const example of examples) {
        const task = await app.store.createTask({
          clientId: northwind.clientId,
          engagementId: northwind.engagementId,
          title: example.title,
          owner: "Sam Rivera",
          status: example.status,
          priority: example.priority,
          dueDate: example.dueDate,
        });
        stored.push({ id: task.id, index: stored.length });
      }
      // One long unbroken title, so a narrow viewport has to wrap the linked
      // title onto more than one line beside its symbol.
      const longTitle = await app.store.createTask({
        clientId: northwind.clientId,
        engagementId: northwind.engagementId,
        title: "Prepare" + "x".repeat(40) + "the year-end review",
        owner: "Sam Rivera",
        status: "in_progress",
        priority: "normal",
        dueDate: "2027-02-01",
      });

      const readRows = (html: string) => {
        const list = readCollection(html, "tasks");
        return list.rows.map((row) => {
          const record = stored.find((entry) => entry.id === row.id);
          const title = row.field("Title")!;
          const status = row.field("Status")!;
          const due = row.field("Due date")!;
          return {
            id: row.id,
            expected: record === undefined ? undefined : examples[record.index]!,
            glyph: title.glyph,
            links: title.links,
            status: status.text,
            due: due.text,
          };
        });
      };
      const check = (rows: ReturnType<typeof readRows>, at: string) => {
        assert.equal(rows.length, 4, `${at}: the List draws every active task once`);
        for (const row of rows) {
          if (row.expected === undefined) continue;
          assert.deepEqual(
            { glyph: row.glyph, links: row.links, status: row.status, due: row.due },
            {
              glyph: row.expected.glyph,
              links: [{ label: row.expected.title, href: `/tasks/${row.id}` }],
              status: row.expected.badge,
              due: row.expected.due,
            },
            `${at}: ${row.expected.title} draws its own status symbol, linked title, written status and dated badge`,
          );
        }
      };

      for (const path of ["/tasks", "/kanban"] as const) {
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, `${path}: ${reply.body}`);
        const group = readRadioGroup(new Page(reply.body), "Task view")!;
        assert.equal(group.selected, path === "/tasks" ? "list" : "board", `${path} keeps its entry choice`);
        const rows = readRows(reply.body);
        check(rows, `${path} (default due-date order)`);
        assert.deepEqual(
          rows.slice(0, 3).map((row) => row.links[0]?.label),
          examples.slice(0, 3).map((one) => one.title),
          `${path}: the default order reads the three active examples in due-date order`,
        );
        // A different sort reorders the records; each symbol still follows its
        // own stored record rather than a row position.
        const sorted = await send(app.origin, { path: `${path === "/kanban" ? "/tasks" : path}?sort=title` });
        assert.equal(sorted.status, 200);
        const sortedRows = readRows(sorted.body);
        check(sortedRows, `${path}: /tasks?sort=title`);
        assert.deepEqual(
          sortedRows.map((row) => row.links[0]?.label),
          [
            "Confirm the workshop agenda",
            "Draft the quarterly plan",
            longTitle.title,
            "Wait for the signed scope",
          ],
          `${path}: the title sort reorders the same active records`,
        );
        // Turning Show done on reveals the finished example under its period.
        const revealed = readCollection(
          (await send(app.origin, { path: `${path === "/kanban" ? "/tasks" : path}?sort=title`, cookie: "devmesh_show_done=1" })).body,
          "tasks",
        );
        const doneRow = revealed.historyRow(stored[3]!.id)!;
        assert.ok(doneRow !== undefined, `${path}: Show done reveals the finished example`);
        assert.deepEqual(
          {
            glyph: doneRow.field("Title")?.glyph,
            links: doneRow.field("Title")?.links,
            status: doneRow.field("Status")?.text,
            due: doneRow.field("Due date")?.text,
          },
          {
            glyph: "circle-check",
            links: [{ label: examples[3]!.title, href: `/tasks/${stored[3]!.id}` }],
            status: "Done",
            due: "Sun 17 Jan 2027",
          },
          `${path}: the revealed done task keeps its own symbol, linked title, badge and date`,
        );
      }

      // The Board entry selects List through its own native switch, and the list
      // panel is then observed at both widths in both themes.
      // Show done is remembered so the revealed done example sits in the List
      // panel's grouped history and every one of the four status symbols is observed.
      const boardEntry = (await send(app.origin, { path: "/kanban", cookie: "devmesh_show_done=1" })).body;
      const wanted = [...stored.slice(0, 3).map((entry) => entry.id), stored[3]!.id, longTitle.id];
      for (const theme of ["light", "dark"] as const) {
        for (const width of [1366, 390] as const) {
          const at = `${width} px ${theme}`;
          await browserFixture.withPage({ html: boardEntry }, { width, theme }, async (view: BrowserPage) => {
            const listChoice = view.locator('[data-view="list"]');
            assert.equal(await view.locator("#view-list").isChecked(), false, `${at}: Board opens checked`);
            await listChoice.click();
            assert.equal(await view.locator("#view-list").isChecked(), true, `${at}: the native switch selects List`);
            const panel = view.locator('[data-panel="task-list"]');
            assert.equal(await panel.isVisible(), true, `${at}: the List panel shows`);
            assert.equal(await view.locator('[data-panel="task-board"]').isVisible(), false,
              `${at}: the Board panel is hidden`);
            const readings = await view.evaluate(({ ids, longId }) => {
              const root = document.querySelector('[data-panel="task-list"]');
              if (root === null) throw new Error("no List panel");
              const visible = (el: Element): boolean => {
                const box = el.getBoundingClientRect();
                if (box.width <= 0 || box.height <= 0) return false;
                for (let node: Element | null = el; node !== null; node = node.parentElement) {
                  const css = getComputedStyle(node);
                  if (css.display === "none" || css.visibility === "hidden") return false;
                  if (css.clipPath === "inset(50%)") return false;
                }
                return true;
              };
              // Sample points in the viewBox's own units, chosen so each shape
              // differs where the four symbols differ.
              const points = {
                ringTop: [12, 3.4],
                leftMid: [9.6, 12],
                rightMid: [14.4, 12],
                centre: [12, 12],
                diskTop: [12, 4],
                barA: [9.5, 13.5],
                barB: [14.5, 13.5],
                tickStart: [7.8, 12.4],
                tickTip: [16.3, 8.8],
              } as const;
              const read = (id: string) => {
                const value = root.querySelector(`[data-record-id="${CSS.escape(id)}"] [data-field-value="Title"]`);
                if (value === null) throw new Error(`no Title value for ${id}`);
                const anchor = value.querySelector("a");
                if (anchor === null) throw new Error(`${id}: the Title value draws no link`);
                const before = Array.from(value.children).filter(
                  (child) => child.compareDocumentPosition(anchor) === Node.DOCUMENT_POSITION_FOLLOWING,
                );
                const symbol = before.length === 1 ? before[0] : null;
                const svg = symbol?.querySelector("svg") ?? null;
                const tileBox = symbol?.getBoundingClientRect() ?? null;
                const anchorBox = anchor.getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(anchor);
                const lines = Array.from(range.getClientRects()).filter((one) => one.width > 0 && one.height > 0);
                const lineTops = Array.from(new Set(lines.map((one) => Math.round(one.top))));
                const firstLine = lines.length === 0
                  ? null
                  : lines.reduce((best, one) => (one.top < best.top ? one : best), lines[0]);
                const shapes = svg === null
                  ? []
                  : Array.from(svg.querySelectorAll("circle,path,rect,line,polyline,polygon")).map((shape) => {
                      const css = getComputedStyle(shape);
                      const geometry = shape as SVGGeometryElement;
                      const box = svg instanceof SVGSVGElement && svg.viewBox.baseVal.width > 0
                        ? svg.viewBox.baseVal
                        : null;
                      const point = (name: keyof typeof points): SVGPoint => {
                        const xy = points[name];
                        const created = svg.createSVGPoint();
                        created.x = box === null ? xy[0] : box.x + (xy[0] / 24) * box.width;
                        created.y = box === null ? xy[1] : box.y + (xy[1] / 24) * box.height;
                        return created;
                      };
                      const fillPainted = css.fill !== "none" && css.fill !== "transparent" && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(css.fill);
                      const strokePainted =
                        css.stroke !== "none" &&
                        css.stroke !== "transparent" &&
                        !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(css.stroke) &&
                        (Number.parseFloat(css.strokeWidth) || 0) > 0;
                      const fills: Record<string, boolean> = {};
                      const strokes: Record<string, boolean> = {};
                      for (const name of Object.keys(points) as (keyof typeof points)[]) {
                        if (fillPainted) fills[name] = geometry.isPointInFill(point(name));
                        if (strokePainted) strokes[name] = geometry.isPointInStroke(point(name));
                      }
                      return { fill: css.fill, stroke: css.stroke, fillPainted, strokePainted, fills, strokes };
                    });
                const wrapperStyle = symbol === null ? null : getComputedStyle(symbol);
                return {
                  found: symbol !== null,
                  pointNames: Object.keys(points),
                  visible: symbol !== null && visible(symbol),
                  hiddenFromAt: symbol !== null && symbol.getAttribute("aria-hidden") === "true",
                  role: symbol?.getAttribute("role") ?? "",
                  tag: symbol?.tagName.toLowerCase() ?? "",
                  wrapperBg: wrapperStyle?.backgroundColor ?? "",
                  wrapperColour: wrapperStyle?.color ?? "",
                  anchorName: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(),
                  anchorBox: { top: anchorBox.top, left: anchorBox.left, width: anchorBox.width, height: anchorBox.height },
                  tileBox: tileBox === null
                    ? null
                    : { top: tileBox.top, left: tileBox.left, width: tileBox.width, height: tileBox.height },
                  tileAfter: tileBox === null || anchorBox === null ? false : tileBox.right <= anchorBox.left + 0.5,
                  firstLine: firstLine === null
                    ? null
                    : { top: firstLine.top, bottom: firstLine.bottom, left: firstLine.left },
                  lineCount: lineTops.length,
                  svgHiddenFromAt: svg?.getAttribute("aria-hidden") === "true",
                  svgFocusable: svg?.getAttribute("focusable") ?? "",
                  svgBox: svg === null
                    ? null
                    : (() => {
                        const b = svg.getBoundingClientRect();
                        return { width: b.width, height: b.height };
                      })(),
                  svgOwner: svg?.closest("a,button,summary,[tabindex]") === null ? true : false,
                  interactive: symbol === null
                    ? false
                    : symbol.matches("a,button,input,select,textarea,summary,[tabindex],[role=button],[role=link]") ||
                      symbol.querySelector("a,button,input,select,textarea,summary,[tabindex]") !== null,
                  shapes,
                  longId,
                };
              };
              return ids.map(read);
            }, { ids: wanted, longId: longTitle.id });

            for (const reading of readings.map((one, index) => ({ ...one, id: wanted[index]! }))) {
              assert.equal(reading.found, true, `${at}: ${reading.id} draws one symbol beside its title`);
              assert.equal(reading.visible, true, `${at}: ${reading.id} shows that symbol`);
              assert.equal(reading.hiddenFromAt, true, `${at}: ${reading.id} hides the decoration from assistive technology`);
              assert.equal(reading.interactive, false, `${at}: ${reading.id} keeps the symbol noninteractive`);
              assert.equal(reading.role, "", `${at}: ${reading.id} gives the symbol no role`);
              assert.equal(reading.tileAfter, true, `${at}: ${reading.id} places the symbol before the title link`);
              assert.equal(reading.svgHiddenFromAt, true, `${at}: ${reading.id} hides the drawn SVG from assistive technology`);
              assert.equal(reading.svgFocusable, "false", `${at}: ${reading.id} keeps the SVG unfocusable`);
              assert.ok(reading.svgBox !== null && reading.svgBox.width > 0 && reading.svgBox.height > 0,
                `${at}: ${reading.id} draws the symbol with nonzero bounds`);
              // The symbol stays on the title's first line, including when the
              // long title wraps: its vertical centre lies inside the first
              // line's own band, not the whole wrapped link.
              assert.ok(reading.firstLine !== null && reading.tileBox !== null, `${at}: ${reading.id} measures the first line`);
              if (reading.id === longTitle.id) {
                assert.ok(reading.lineCount > 1, `${at}: the long title wraps onto more than one line`);
              }
              const centre = reading.tileBox!.top + reading.tileBox!.height / 2;
              assert.ok(
                centre >= reading.firstLine!.top && centre <= reading.firstLine!.bottom,
                `${at}: ${reading.id} aligns the symbol with the first line of the title (${centre} vs ${reading.firstLine!.top}..${reading.firstLine!.bottom})`,
              );
            }

            // The four example records, by stored id: each draws a distinct shape.
            const shapesOf = (id: string) => {
              const reading = readings[wanted.indexOf(id)]!;
              const paintedFill = reading.shapes.filter((one) => one.fillPainted);
              const paintedStroke = reading.shapes.filter((one) => one.strokePainted);
              const anyFill = (name: string): boolean => paintedFill.some((one) => one.fills[name] === true);
              const anyStroke = (name: string): boolean => paintedStroke.some((one) => one.strokes[name] === true);
              const ring = anyStroke("ringTop");
              return { reading, paintedFill, paintedStroke, anyFill, anyStroke, ring };
            };
            const ids = wanted;
            const open = shapesOf(ids[0]!);
            assert.equal(open.ring, true, `${at}: the Open symbol outlines a ring`);
            assert.equal(open.anyFill("centre"), false, `${at}: the Open symbol is a hollow circle`);
            assert.equal(open.anyFill("rightMid") || open.anyFill("leftMid"), false,
              `${at}: the Open circle holds no filled half`);
            assert.ok(
              !open.paintedStroke.some((one) => one.strokes.tickStart === true || one.strokes.tickTip === true) &&
                open.anyFill("diskTop") === false,
              `${at}: the Open symbol carries neither a tick nor a filled disk`,
            );
            assert.equal(open.anyStroke("barA") || open.anyStroke("barB"), false,
              `${at}: the Open symbol draws no pause bars`);

            const active = shapesOf(ids[1]!);
            assert.equal(active.ring, true, `${at}: the In progress symbol outlines a ring`);
            assert.equal(active.anyFill("rightMid"), true, `${at}: the In progress circle fills its right half`);
            assert.equal(active.anyFill("leftMid"), false, `${at}: the In progress circle leaves its left half empty`);
            assert.equal(active.anyFill("diskTop"), false, `${at}: the In progress symbol draws no filled disk`);
            assert.equal(active.paintedStroke.some((one) => one.strokes.tickStart === true || one.strokes.tickTip === true), false,
              `${at}: the In progress symbol carries no tick`);

            const waiting = shapesOf(ids[2]!);
            assert.equal(waiting.ring, true, `${at}: the Waiting symbol outlines a ring`);
            assert.equal(waiting.anyStroke("barA"), true, `${at}: the Waiting symbol draws the left pause bar`);
            assert.equal(waiting.anyStroke("barB"), true, `${at}: the Waiting symbol draws the right pause bar`);
            assert.equal(waiting.anyStroke("centre"), false, `${at}: a gap separates the two pause bars`);
            assert.equal(waiting.anyFill("centre"), false, `${at}: the Waiting circle holds no filled area`);
            assert.equal(waiting.paintedStroke.some((one) => one.strokes.tickStart === true || one.strokes.tickTip === true), false,
              `${at}: the Waiting symbol carries no tick`);

            const done = shapesOf(ids[3]!);
            assert.equal(done.anyFill("centre"), true, `${at}: the Done symbol fills its disk`);
            assert.equal(done.anyFill("leftMid") && done.anyFill("rightMid") && done.anyFill("diskTop"), true,
              `${at}: the Done disk is filled across`);
            const tickStrokes = done.paintedStroke.filter((one) => one.strokes.tickStart === true || one.strokes.tickTip === true);
            assert.ok(
              tickStrokes.some((one) => one.strokes.tickStart === true && one.strokes.tickTip === true),
              `${at}: the Done symbol strokes a checkmark across the disk`,
            );

            // Contrast: every painted defining stroke or fill reads at 3:1 or
            // better against the surface it is actually drawn on — an earlier
            // painted fill under the same sample point, else the symbol's tile.
            const pointNames = readings[0]?.pointNames ?? [];
            for (const { id, ...one } of readings.map((entry, index) => ({ ...entry, id: wanted[index]! }))) {
              const tile = one.wrapperBg;
              assert.ok(isPaintedColor(tile), `${at}: ${id} paints the symbol's tile`);
              const over = (index: number, name: string): string => {
                for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
                  const under = one.shapes[earlier]!;
                  if (under.fillPainted && under.fills[name] === true) return under.fill;
                }
                return tile;
              };
              for (const [index, shape] of one.shapes.entries()) {
                if (shape.fillPainted) {
                  assert.ok(isPaintedColor(shape.fill), `${at}: ${id} fills opaquely`);
                  const name = pointNames.find((key) => shape.fills[key] === true) ?? pointNames[0] ?? "centre";
                  const behind = over(index, name);
                  assert.ok(computedContrast(shape.fill, behind) >= 3,
                    `${at}: ${id}'s fill ${shape.fill} contrasts with ${behind} at ${name} (${computedContrast(shape.fill, behind).toFixed(2)})`);
                }
                if (shape.strokePainted) {
                  assert.ok(isPaintedColor(shape.stroke), `${at}: ${id} strokes opaquely`);
                  const name = pointNames.find((key) => shape.strokes[key] === true) ?? pointNames[0] ?? "centre";
                  const behind = over(index, name);
                  assert.ok(computedContrast(shape.stroke, behind) >= 3,
                    `${at}: ${id}'s stroke ${shape.stroke} contrasts with ${behind} at ${name} (${computedContrast(shape.stroke, behind).toFixed(2)})`);
                }
              }
            }
            // The Done tick is stroked in an ink distinct from the disk, at 3:1.
            const doneReading = readings[wanted.indexOf(ids[3]!)]!;
            const diskFill = doneReading.shapes.find((one) => one.fillPainted && one.fills.centre === true)?.fill ?? "";
            const tickStroke = doneReading.shapes.find((one) => one.strokePainted && one.strokes.tickStart === true)?.stroke ?? "";
            assert.ok(isPaintedColor(diskFill) && isPaintedColor(tickStroke), `${at}: the Done disk and tick are painted`);
            assert.notEqual(tickStroke, diskFill, `${at}: the Done tick contrasts with the disk by colour`);
            assert.ok(computedContrast(tickStroke, diskFill) >= 3,
              `${at}: the Done tick ${tickStroke} contrasts with its disk ${diskFill} (${computedContrast(tickStroke, diskFill).toFixed(2)})`);

            // Keyboard order: Tab reaches the title link without ever landing on
            // the decorative symbol.
            for (const id of ids) {
              const anchor = panel.locator(`[data-record-id="${id}"] [data-field-value="Title"] a`).first();
              const handle = await anchor.elementHandle();
              assert.ok(handle !== null, `${at}: ${id} keeps a title link`);
              await view.mouse.move(0, 0);
              await view.evaluate(() => {
                const active = document.activeElement;
                if (active instanceof HTMLElement) active.blur();
              });
              let reached = false;
              for (let presses = 0; presses < 400 && !reached; presses += 1) {
                await view.keyboard.press("Tab");
                const where = await view.evaluate(() => {
                  const active = document.activeElement;
                  if (active === null) return { onGlyph: false, onSymbol: false };
                  const onGlyph =
                    active.tagName.toLowerCase() === "svg" ||
                    active.closest("[data-icon]") !== null ||
                    active.hasAttribute("data-icon") ||
                    false;
                  return { onGlyph, onSymbol: active.matches("[data-icon]") };
                });
                assert.equal(where.onGlyph, false, `${at}: ${id}: Tab never lands on the decorative symbol`);
                assert.equal(where.onSymbol, false, `${at}: ${id}: the symbol wrapper never takes focus`);
                reached = await view.evaluate((element) => document.activeElement === element, handle);
              }
              assert.ok(reached, `${at}: keyboard Tab reaches the ${id} title link`);
              const focused = await computedStyle(anchor, ["outline-style", "outline-width"]);
              assert.equal(focused["outline-style"], "solid", `${at}: ${id} keeps its visible title focus ring`);
            }
          });
        }
      }
    } finally {
      await app.close();
    }
  });

  it("escapes stored text and ids in both panels and never renders a stored element", async () => {
    const snapshot = {
      clients: [{ id: "client/a&b", name: "Client \"A\" <b> & Co", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
      engagements: [],
      projects: [],
      tasks: [
        {
          id: "task/<x>",
          title: '<script>alert("q")</script> & more',
          status: "open" as const,
          priority: "low" as const,
          owner: "<i>Sam</i>",
          clientId: "client/a&b",
          engagementId: "eng/1",
          context: "",
        },
      ],
      items: [],
      meetings: [],
    } satisfies Snapshot;
    for (const initial of ["list", "board"] as const) {
      const page = renderWorkspaceListPage("tasks", snapshot, NOW);
      const main = mainOf(page.html);
      assert.ok(!main.includes('<script>alert'), `${initial}: the title never becomes a script`);
      assert.ok(main.includes("&lt;script&gt;alert(&quot;q&quot;)&lt;/script&gt; &amp; more"),
        `${initial}: the title is escaped in the document`);
      assert.ok(!main.includes('id="task/<x>"'), `${initial}: a stored id never reaches an attribute raw`);
      assert.ok(main.includes("/tasks/task%2F%3Cx%3E"), `${initial}: each raw id is one encoded segment`);
      assert.ok(!/<[^>]*\son\w+=/.test(main), `${initial}: stored text never becomes an event handler`);
    }
  });
});

// ---------------------------------------------------------------------------
// Collision-qualified meetings and clients: identical titles and dates are
// told apart in the Meetings table before a visitor opens one, and a duplicate
// active client is qualified in the Client cell
// ---------------------------------------------------------------------------

describe("workspace lists: collision-qualified meetings and clients", () => {
  it("D1: qualifies identical meetings with their meeting and project numbers and follows each row's own links", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      app.ticks.set(new Date(2026, 11, 5, 12, 0, 0));
      const first = await app.store.createClient({ name: "Northwind Advisory" });
      const duplicate = await app.store.createClient({ name: "Northwind Advisory" });
      assert.deepEqual([first.id, duplicate.id], ["client-1", "client-2"],
        "the pair of identically named clients takes the first two client ids");
      const engagement = await app.store.createEngagement({ clientId: first.id, name: "Q1 growth plan" });
      assert.equal(engagement.id, "engagement-1");
      const project = await app.store.createProject({ engagementId: engagement.id, name: "Pricing review" });
      assert.equal(project.id, "project-1");
      const one = await app.store.createMeeting({
        clientId: first.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Review",
        date: "2026-12-03",
      });
      const two = await app.store.createMeeting({
        clientId: first.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Review",
        date: "2026-12-03",
      });
      assert.deepEqual([one.id, two.id], ["meeting-1", "meeting-2"], "the pair takes meeting-1 and meeting-2");

      const body = (await send(app.origin, { path: "/meetings" })).body;
      const list = readCollection(body, "meetings");
      // Meetings order latest date first, ties by descending id, so the second
      // meeting leads; each row carries its own qualified label and its own
      // detail destination.
      assert.deepEqual(list.ids, ["meeting-2", "meeting-1"],
        "the two identical meetings are drawn in the selector's order, once each");
      assert.deepEqual(
        list.rows.map((row) => [row.title, row.href]),
        [
          ["Review (Meeting #2) · Pricing review (Project #1)", "/meetings/meeting-2"],
          ["Review (Meeting #1) · Pricing review (Project #1)", "/meetings/meeting-1"],
        ],
        "each row qualifies its own meeting and its own project and links its own record",
      );
      assert.deepEqual(list.columns.map((column) => column.label),
        ["Title", "Meeting date", "Client"],
        "the Meetings table keeps its three associated columns");
      assert.deepEqual(list.add, { label: "Add meeting", href: "/new/meeting" },
        "the collection keeps its one Add meeting action");
      for (const row of list.rows) {
        const cells = list.cellsOf(row);
        assert.equal(cells.length, 3, "every meeting row has three cells");
        assert.deepEqual(cells.map((cell) => cell.text), [
          row.title,
          "Thu 3 Dec 2026",
          "Northwind Advisory (Client #1)",
        ], `${row.id}: the row reads its own qualified title, its date and its qualified client`);
        assert.equal(row.datetime, "2026-12-03", `${row.id}: the stored day is the row's own`);
        assert.equal(row.field("Meeting date")!.links.length, 0, `${row.id}: the date is words, not a link`);
        // The duplicate active client has no meetings of its own, and still
        // qualifies the Client cell: the rule is over the visible client list.
        assert.deepEqual(cells[2].links, [
          { label: "Northwind Advisory (Client #1)", href: "/clients/client-1" },
        ], `${row.id}: the Client value is that client's own qualified link`);
      }

      // The identifiers stay readable inside their own rows at both widths in
      // both themes: the label is the row's whole linked title and the pair fits.
      for (const row of list.rows) {
        for (const width of [390, 1366] as const) {
          for (const theme of ["light", "dark"] as const) {
            const seen = await list.observe(row, { width, theme });
            const number = row.id === "meeting-2" ? "#2" : "#1";
            assert.deepEqual(seen.pairs[0].links, [{ label: row.title, href: row.href }],
              `${row.id} ${width}/${theme}: the whole qualified label is the one title link`);
            assert.deepEqual(seen.meeting?.primary, `Review (Meeting ${number})`,
              `${row.id} ${width}/${theme}: the primary text is the title and its meeting number`);
            assert.equal(seen.meeting?.secondary, "· Pricing review (Project #1)",
              `${row.id} ${width}/${theme}: the parent context is its own secondary text with the middle dot`);
            assert.equal(seen.meeting?.secondaryOwnLine, true,
              `${row.id} ${width}/${theme}: the parent context sits on its own line`);
            assert.equal(seen.meeting?.primaryProminent, true,
              `${row.id} ${width}/${theme}: the primary text is heavier and stronger than its context`);
            assert.deepEqual(seen.meeting?.tail, `Review (Meeting ${number})`,
              `${row.id} ${width}/${theme}: the final title word travels with the meeting identifier`);
            assert.ok(seen.meeting?.identifiers.every((one) => one.intact),
              `${row.id} ${width}/${theme}: every generated identifier is kept together`);
            assert.ok(seen.meeting?.identifiers.some((one) => one.text === `(Meeting ${number})`),
              `${row.id} ${width}/${theme}: the meeting identifier is drawn`);
            assert.ok(seen.meeting?.identifiers.some((one) => one.text === "(Project #1)"),
              `${row.id} ${width}/${theme}: the project identifier is drawn`);
            assert.ok(seen.pairs.every((pair) => pair.fits),
              `${row.id} ${width}/${theme}: every pair fits the card, so no identifier is clipped`);
          }
        }
      }

      // Following each row's own detail link opens that meeting's record, whose
      // heading carries the same compact per-meeting number the list draws,
      // without the list's parent suffix.
      for (const row of list.rows) {
        const detail = await send(app.origin, { path: row.href });
        assert.equal(detail.status, 200, `${row.href} opens the meeting the row names`);
        const compact = row.id === "meeting-2" ? "Review (Meeting #2)" : "Review (Meeting #1)";
        assert.deepEqual(headingsOf(detail.body), [compact],
          `${row.href} heads the compact numbered title for its own meeting`);
        assert.ok(!detail.body.includes(row.title),
          `${row.href} never stores or displays the list's parent-qualified label as its title`);
      }

      // Sorting by Title still compares the stored titles and then the ids, so
      // the ascending pair puts meeting-1 first, each with its own qualified label.
      const byTitle = await send(app.origin, { path: "/meetings?sort=title" });
      const sorted = readCollection(byTitle.body, "meetings");
      assert.deepEqual(sorted.columns.map((column) => column.sort || "-"),
        ["ascending", "-", "-"], "the Title header is the one marked as sorted");
      assert.deepEqual(
        sorted.rows.map((row) => [row.id, row.title, row.href]),
        [
          ["meeting-1", "Review (Meeting #1) · Pricing review (Project #1)", "/meetings/meeting-1"],
          ["meeting-2", "Review (Meeting #2) · Pricing review (Project #1)", "/meetings/meeting-2"],
        ],
        "?sort=title orders meeting-1 before meeting-2 on the stored title and id",
      );
    } finally {
      await app.close();
    }
  });

  it("falls back to the engagement for projectless collisions and qualifies only the visible collection", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const client = await app.store.createClient({ name: "Northwind Advisory" });
      const archivedNamesake = await app.store.createClient({ name: "Northwind Advisory" });
      await app.store.setArchived("client", archivedNamesake.id, true);
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
      assert.equal(engagement.id, "engagement-1");
      const archivedProject = await app.store.createProject({
        engagementId: engagement.id,
        name: "Pricing review",
      });
      await app.store.setArchived("project", archivedProject.id, true);

      // Two projectless meetings colliding on the same title and date.
      const one = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Review",
        date: "2026-12-03",
      });
      const two = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Review",
        date: "2026-12-03",
      });
      // A third projectless meeting shares the title on another date, so it is
      // a visible singleton and stays plain.
      const otherDay = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Review",
        date: "2026-12-04",
      });
      // A namesake hidden behind an archived project never enters the visible
      // collection, so it can never qualify a visible meeting: it shares both
      // the title and the exact stored date of that visible singleton, so only
      // the archival rule keeps it from making the singleton a collision.
      const hiddenNamesake = await app.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: archivedProject.id,
        title: "Review",
        date: "2026-12-04",
      });
      assert.deepEqual(
        [one.id, two.id, otherDay.id, hiddenNamesake.id],
        ["meeting-1", "meeting-2", "meeting-3", "meeting-4"],
        "the fixture takes the ids the qualified labels are numbered from",
      );

      const body = (await send(app.origin, { path: "/meetings" })).body;
      const list = readCollection(body, "meetings");
      assert.deepEqual(
        list.rows.map((row) => [row.id, row.title, row.href]),
        [
          ["meeting-3", "Review", "/meetings/meeting-3"],
          ["meeting-2", "Review (Meeting #2) · Q1 growth plan (Engagement #1)", "/meetings/meeting-2"],
          ["meeting-1", "Review (Meeting #1) · Q1 growth plan (Engagement #1)", "/meetings/meeting-1"],
        ],
        "the archived project's namesake is hidden, the dated singleton stays plain and the earlier pair is numbered",
      );
      assert.equal(list.row(otherDay.id)!.datetime, "2026-12-04", "the singleton keeps its own stored day");

      // The archived namesake client causes no collision: the one active
      // Northwind Advisory is a singleton in the visible client list.
      for (const id of [one.id, two.id, otherDay.id]) {
        const row = list.row(id)!;
        assert.deepEqual(row.field("Client")!.links, [
          { label: "Northwind Advisory", href: `/clients/${client.id}` },
        ], `${id}: the Client cell stays plain when only archived namesakes share the name`);
      }
    } finally {
      await app.close();
    }
  });

  it("keeps colliding meeting labels escaped once and their destinations encoded", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const client = await app.store.createClient({ name: "Escaped & Co" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Board <work>" });
      const title = "Review <b> & \"q\"";
      for (let n = 0; n < 2; n++) {
        await app.store.createMeeting({
          clientId: client.id,
          engagementId: engagement.id,
          title,
          date: "2026-12-03",
        });
      }
      const body = (await send(app.origin, { path: "/meetings" })).body;
      const list = readCollection(body, "meetings");
      assert.deepEqual(list.rows.map((row) => row.title), [
        `Review <b> & "q" (Meeting #2) · Board <work> (Engagement #1)`,
        `Review <b> & "q" (Meeting #1) · Board <work> (Engagement #1)`,
      ], "the qualified label is plain text for the reader");
      const main = mainOf(body);
      assert.ok(main.includes("Review &lt;b&gt;"), "the stored title's own markup characters are escaped");
      assert.ok(main.includes("&amp;"), "the stored ampersand is escaped once");
      assert.ok(main.includes("&quot;q&quot;"), "the stored quotes are escaped once");
      assert.ok(main.includes("· Board &lt;work&gt;"), "the generated middle dot precedes the escaped parent name");
      assert.ok(main.includes("(Meeting #2)"), "the generated meeting identifier is plain escaped text");
      assert.ok(main.includes("(Engagement #1)"), "the generated engagement identifier is plain escaped text");
      assert.ok(!main.includes(title), "the stored title never reaches the document as markup");
      assert.deepEqual(list.rows.map((row) => row.href), ["/meetings/meeting-2", "/meetings/meeting-1"]);
      assert.ok(!/<[^>]*\son\w+=/.test(main), "no stored text becomes an event handler");
    } finally {
      await app.close();
    }
  });
});
