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
import { unescapeHtml } from "./fixtures/transcript-http.ts";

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
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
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

/** The table scroll region, which must be one focusable, labelled region. */
function regionOf(main: string): string {
  const match = /<div class="table-scroll" role="region" aria-label="([^"]*)" tabindex="0">([\s\S]*?)<\/div>/.exec(
    main,
  );
  assert.ok(match !== null, "the rows sit in one named, focusable table region");
  assert.ok(match[1] !== "", "the region is labelled");
  return match[2];
}

/** The column headings of the table, with the raw header tags kept. */
function headersOf(main: string): { text: string; tag: string }[] {
  const table = regionOf(main);
  return [...table.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => ({
    text: textOf(m[1]),
    tag: m[0],
  }));
}

/** The body rows of the table, each as its list of cells. */
function rowsOf(main: string): string[][] {
  const table = regionOf(main);
  const body = /<tbody[^>]*>([\s\S]*?)<\/tbody>/.exec(table);
  assert.ok(body !== null, "the table has a body");
  const rows = [...body[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) =>
    [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]),
  );
  assert.ok(rows.length > 0, "the table has rows");
  return rows;
}

/** One cell's text without its hidden-at-desktop phone label. */
function valueOf(cell: string): string {
  return textOf(cell.replace(/<span class="phone-label" aria-hidden="true">[^<]*<\/span>/g, ""));
}

/** One row's five visible cells, tags stripped and phone labels removed. */
function textsOf(row: string[]): string[] {
  return row.map((cell) => valueOf(cell));
}

/** The phone labels of one row, in cell order, as their visible words. */
function labelsOf(row: string[]): string[] {
  return [...row.join("").matchAll(/<span class="phone-label" aria-hidden="true">([^<]*)<\/span>/g)].map(
    (m) => textOf(m[1]),
  );
}

/** The detail ids a table links, in document order. */
function rowHrefs(main: string, family: "tasks" | "items" | "meetings"): string[] {
  return [...regionOf(main).matchAll(/<a href="([^"]*)"[^>]*>/g)]
    .map((m) => unescapeHtml(m[1]))
    .filter((href) => href.startsWith(`/${family}/`));
}

/** The visible text and target of the first anchor in a cell. */
function linkOf(cell: string): { href: string; text: string } {
  const match = /<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(cell);
  assert.ok(match !== null, "the cell links a record");
  return { href: unescapeHtml(match[1]), text: textOf(match[2]) };
}

/** The badges in a fragment: visible label and semantic tone. */
function badgesOf(fragment: string): { label: string; tone: string }[] {
  return [...fragment.matchAll(/<span class="[^"]*badge[^"]*" data-tone="([^"]*)">([\s\S]*?)<\/span>/g)].map(
    (m) => ({ label: textOf(m[2]), tone: m[1] }),
  );
}

/** The missing-value marks in a fragment, with their accessible names. */
function marksOf(fragment: string): string[] {
  return [...fragment.matchAll(/<span role="img" aria-label="([^"]*)">([^<]*)<\/span>/g)].map(
    (m) => `${m[1]}:${m[2]}`,
  );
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
  { path: "/tasks", title: "Tasks", add: "Add task", href: "/new/task", empty: "No tasks in this workspace yet." },
  { path: "/items", title: "Work items", add: "Add work item", href: "/new/work-item", empty: "No work items in this workspace yet." },
  { path: "/meetings", title: "Meetings", add: "Add meeting", href: "/new/meeting", empty: "No meetings in this workspace yet." },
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
        const after = afterTitle(mainOf(reply.body));
        assert.ok(
          after.startsWith(`<p><a href="${index.href}" class="action-secondary ui-link">${index.add}</a></p>`),
          `${index.path} puts the one secondary Add link immediately below the title: ${after.slice(0, 160)}`,
        );
        assert.equal(after.match(/<a /g)?.length, 1, `${index.path} offers one Add action in main`);
        assert.ok(after.includes(index.empty), `${index.path} says ${index.empty}`);
        assert.ok(!/<table/.test(after), `${index.path} renders no empty table`);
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
      assert.deepEqual(
        headersOf(taskMain).map((h) => h.text),
        ["Title", "Status", "Owner", "Due date", "Client"],
      );
      const taskRows = rowsOf(taskMain);
      assert.equal(taskRows.length, 2);
      for (const row of taskRows) assert.equal(row.length, 5, "every task row has five cells");
      // Default ordering is earliest due date first.
      assert.deepEqual(
        taskRows.map((row) => linkOf(row[0]).text),
        ["Draft <v2>", "Later"],
      );
      const draft = taskRows[0];
      assert.deepEqual(textsOf(draft), ["Draft <v2>", "In progress", "Sam", "Tue 29 Feb 2028 Due soon", "A & B"]);
      assert.match(draft[3], /<time datetime="2028-02-29">Tue 29 Feb 2028<\/time>/);
      assert.deepEqual(badgesOf(draft[1]), [{ label: "In progress", tone: "info" }]);
      assert.deepEqual(badgesOf(draft[3]), [{ label: "Due soon", tone: "warning" }]);
      assert.ok(!taskMain.includes("Draft <v2>"), "the title's markup characters are escaped");
      assert.ok(taskMain.includes("Draft &lt;v2&gt;"));
      assert.deepEqual(linkOf(draft[0]), { href: `/tasks/${task.id}`, text: "Draft <v2>" });
      assert.deepEqual(linkOf(draft[4]), { href: `/clients/${a.clientId}`, text: "A & B" });

      const detail = await send(app.origin, { path: linkOf(draft[0]).href });
      assert.equal(detail.status, 200, "the task title opens its record");
      assert.match(detail.body, /Draft &lt;v2&gt;/);
      const clientPage = await send(app.origin, { path: linkOf(draft[4]).href });
      assert.equal(clientPage.status, 200, "the client name opens the client");
      assert.match(clientPage.body, /A &amp; B/);

      const items = await send(app.origin, { path: "/items" });
      assert.equal(items.status, 200);
      const itemMain = mainOf(items.body);
      assert.deepEqual(headingsOf(items.body), ["Work items"]);
      assert.deepEqual(
        headersOf(itemMain).map((h) => h.text),
        ["Title", "Status", "Owner", "Due date", "Client"],
      );
      const itemRow = rowsOf(itemMain)[0];
      assert.equal(itemRow.length, 5, "every item row has five cells");
      assert.equal(linkOf(itemRow[0]).text, "Chase <it>");
      assert.ok(itemRow[0].includes("Follow-up"), "the kind is plain escaped text beside the title");
      assert.ok(!itemRow[0].includes("<em>"), "the kind is not a badge");
      assert.deepEqual(badgesOf(itemRow[1]), [{ label: "Closed", tone: "success" }]);
      assert.deepEqual(marksOf(itemRow[2]), ["Not applicable:\u2014"]);
      assert.deepEqual(marksOf(itemRow[3]), ["Not applicable:\u2014"]);
      assert.deepEqual(linkOf(itemRow[4]), { href: `/clients/${a.clientId}`, text: "A & B" });
      assert.ok(!itemMain.includes("Chase <it>"), "the item title is escaped");
      const itemDetail = await send(app.origin, { path: linkOf(itemRow[0]).href });
      assert.equal(itemDetail.status, 200, "the item title opens its record");
      const itemClient = await send(app.origin, { path: linkOf(itemRow[4]).href });
      assert.equal(itemClient.status, 200, "the item's client opens the client");

      const meetings = await send(app.origin, { path: "/meetings" });
      assert.equal(meetings.status, 200);
      const meetingMain = mainOf(meetings.body);
      assert.deepEqual(headingsOf(meetings.body), ["Meetings"]);
      assert.deepEqual(
        headersOf(meetingMain).map((h) => h.text),
        ["Title", "Status", "Owner", "Meeting date", "Client"],
      );
      const meetingRow = rowsOf(meetingMain)[0];
      assert.equal(meetingRow.length, 5, "every meeting row has five cells");
      assert.deepEqual(textsOf(meetingRow), ["Kick <off>", "\u2014", "\u2014", "Tue 29 Feb 2028", "A & B"]);
      assert.match(meetingRow[3], /<time datetime="2028-02-29">Tue 29 Feb 2028<\/time>/);
      assert.deepEqual(marksOf(meetingRow[1]), ["Not applicable:\u2014"]);
      assert.deepEqual(marksOf(meetingRow[2]), ["Not applicable:\u2014"]);
      assert.deepEqual(badgesOf(meetingRow.join("")), [], "a meeting carries no attention badge");
      const meetingDetail = await send(app.origin, { path: linkOf(meetingRow[0]).href });
      assert.equal(meetingDetail.status, 200, "the meeting title opens its record");
      const meetingClient = await send(app.origin, { path: linkOf(meetingRow[4]).href });
      assert.equal(meetingClient.status, 200, "the meeting's client opens the client");

      assert.ok(second.id !== undefined);
    } finally {
      await app.close();
    }
  });

  it("marks overdue, due soon, absent and done tasks as the shared labels say", async () => {
    const app = await running(undefined, { fixedClock: true });
    try {
      const a = await seedClient(app.store, "Acme");
      const make = (title: string, dueDate: string | undefined, owner: string, status: "open" | "done"): Promise<unknown> =>
        app.store.createTask({
          clientId: a.clientId,
          engagementId: a.engagementId,
          title,
          ...(dueDate === undefined ? {} : { dueDate }),
          owner,
          status,
        });
      await make("Overdue now", "2028-02-20", "Sam", "open");
      await make("Seven days", "2028-03-06", "Sam", "open");
      await make("Eight days", "2028-03-07", "Sam", "open");
      await make("Finished", "2028-02-20", "Sam", "done");
      await make("Undated", undefined, "", "open");
      const reply = await send(app.origin, { path: "/tasks" });
      const rows = rowsOf(mainOf(reply.body));
      const byTitle = new Map(rows.map((row) => [linkOf(row[0]).text, row]));
      assert.deepEqual(badgesOf(byTitle.get("Overdue now")![3]), [{ label: "Overdue", tone: "danger" }]);
      assert.deepEqual(badgesOf(byTitle.get("Seven days")![3]), [{ label: "Due soon", tone: "warning" }]);
      assert.deepEqual(badgesOf(byTitle.get("Eight days")![3]), []);
      assert.deepEqual(badgesOf(byTitle.get("Finished")![3]), [], "a done task has no attention badge");
      assert.deepEqual(badgesOf(byTitle.get("Finished")![1]), [{ label: "Done", tone: "success" }]);
      const undated = byTitle.get("Undated")!;
      assert.deepEqual(badgesOf(undated[3]), [], "an undated task has no attention badge");
      assert.deepEqual(marksOf(undated[2]), ["Not set:\u2014"]);
      assert.deepEqual(marksOf(undated[3]), ["Not set:\u2014"]);
      assert.deepEqual(textsOf(undated), ["Undated", "Open", "\u2014", "\u2014", "Acme"]);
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
      const page = renderWorkspaceListPage(one.family, snapshot, NOW);
      assert.deepEqual(headingsOf(page.html), [one.title]);
      const main = mainOf(page.html);
      const rows = rowsOf(main);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].length, 5, "the injected markup never adds a cell");
      assert.deepEqual(linkOf(rows[0][0]), { href: `/${one.family}/${encodeURIComponent(one.id)}`, text: one.titleText });
      assert.ok(rows[0][0].includes("&lt;") || !one.titleText.includes("<"), "the title is escaped");
      assert.deepEqual(linkOf(rows[0][4]), {
        href: `/clients/${encodeURIComponent(clientId)}`,
        text: 'Client "A" <b> & Co',
      });
      const hrefs = rowHrefs(main, one.family);
      assert.equal(hrefs.length, 1, "exactly one detail link per record");
      assert.equal(hrefs[0], `/${one.family}/${encodeURIComponent(one.id)}`, "each raw id is one encoded segment");
      assert.ok(!hrefs[0].includes("<") && !hrefs[0].includes('"'), "the encoded segment carries no raw markup");
      // Only the renderer's own elements appear: nothing stored became a tag.
      assert.ok(
        !/<(?!\/?(?:main|a|span|time|div|table|thead|tbody|tr|th|td|h1|p)\b)[^>]*>/.test(main),
        "stored text never becomes an element",
      );
      assert.ok(!/<[^>]*\son\w+=/.test(main), "stored text never becomes an event-handler attribute");
      assert.ok(rows[0][0].includes(escapeHtml(one.titleText)), "the title appears as literal escaped text");
    }
    // The owner is stored text, never an enum: it is escaped verbatim.
    const tasks = renderWorkspaceListPage("tasks", snapshot, NOW);
    const owner = rowsOf(mainOf(tasks.html))[0][2];
    assert.equal(valueOf(owner), "<i>Sam</i>");
    assert.ok(owner.includes("&lt;i&gt;Sam&lt;/i&gt;"));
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
        rowsOf(mainOf((await send(app.origin, { path })).body)).map((row) => linkOf(row[0]).text);

      const bare = await send(app.origin, { path: "/tasks" });
      assert.deepEqual(await titles("/tasks"), ["Alpha", "Beta"], "the bare list is earliest due date first");
      assert.deepEqual(
        headersOf(mainOf(bare.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["-", "-", "-", "ascending", "-"],
        "only the effective header carries aria-sort",
      );

      const titleSort = headersOf(mainOf(bare.body))[0].text;
      assert.equal(titleSort, "Title");
      const titleHref = /<a href="([^"]*)"[^>]*>Title<\/a>/.exec(regionOf(mainOf(bare.body)))![1];
      assert.equal(titleHref, "?sort=title", "the Title header links its sort");
      const byTitle = await send(app.origin, { path: `/tasks${titleHref}` });
      assert.deepEqual(
        rowsOf(mainOf(byTitle.body)).map((row) => linkOf(row[0]).text),
        ["Alpha", "Beta"],
        "Title orders Alpha then Beta",
      );
      assert.deepEqual(
        headersOf(mainOf(byTitle.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["ascending", "-", "-", "-", "-"],
        "the Title header is the only marked one",
      );

      const clientHref = /<a href="([^"]*)"[^>]*>Client<\/a>/.exec(regionOf(mainOf(bare.body)))![1];
      assert.equal(clientHref, "?sort=client", "the Client header links its sort");
      const byClient = await send(app.origin, { path: `/tasks${clientHref}` });
      assert.deepEqual(
        rowsOf(mainOf(byClient.body)).map((row) => linkOf(row[0]).text),
        ["Beta", "Alpha"],
        "Client orders Beta's client first",
      );
      assert.deepEqual(
        headersOf(mainOf(byClient.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["-", "-", "-", "-", "ascending"],
      );

      // A repeated parameter reads its first value, exactly as a browser form does.
      const first = await send(app.origin, { path: "/tasks?sort=client&sort=title" });
      assert.deepEqual(
        rowsOf(mainOf(first.body)).map((row) => linkOf(row[0]).text),
        ["Beta", "Alpha"],
        "the first sort value wins",
      );
      assert.deepEqual(
        headersOf(mainOf(first.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["-", "-", "-", "-", "ascending"],
      );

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
      assert.deepEqual(
        headersOf(mainOf(meetings.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["-", "-", "-", "descending", "-"],
        "the meeting date header is descending on the default",
      );

      const items = await send(app.origin, { path: "/items" });
      const itemHeaders = headersOf(mainOf(items.body));
      assert.deepEqual(itemHeaders.map((h) => h.text), ["Title", "Status", "Owner", "Due date", "Client"]);
      assert.ok(!/<a /.test(itemHeaders[3].tag), "work items have no date sort link");
      assert.deepEqual(
        itemHeaders.map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["ascending", "-", "-", "-", "-"],
        "items default to an ascending Title",
      );
      const itemFallback = await send(app.origin, { path: "/items?sort=date" });
      assert.deepEqual(
        headersOf(mainOf(itemFallback.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["ascending", "-", "-", "-", "-"],
        "an unsupported date sort falls back to Title",
      );
      assert.ok(alpha.id !== undefined && beta.id !== undefined);

      // A later bare GET restores the default ordering.
      const restored = await send(app.origin, { path: "/tasks" });
      assert.deepEqual(
        headersOf(mainOf(restored.body)).map((h) => (/aria-sort="([^"]*)"/.exec(h.tag)?.[1] ?? "-")),
        ["-", "-", "-", "ascending", "-"],
        "a bare GET restores the default",
      );
    } finally {
      await app.close();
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
        const hrefs = rowHrefs(mainOf(reply.body), family);
        assert.deepEqual(
          hrefs,
          expected.map((id) => `/${family}/${encodeURIComponent(id)}`),
          `${family} renders all 25 ids exactly once, in selector order`,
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
        const hrefs = rowHrefs(mainOf(reply.body), family);
        assert.deepEqual(
          new Set(hrefs),
          new Set([
            `/${family}/${linked[familyOf[family]].id}`,
            `/${family}/${siblings[familyOf[family]].id}`,
          ]),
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
        assert.deepEqual(
          rowHrefs(mainOf(reply.body), family),
          [`/${family}/${siblings[familyOf[family]].id}`],
          `${family} keeps only the projectless sibling`,
        );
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
      assert.match(main, /<div class="table-scroll" role="region" aria-label="Tasks" tabindex="0">/);
      assert.ok(reply.body.includes(".table-scroll{max-width:100%;overflow-x:auto"), "the region scrolls itself");
      assert.ok(reply.body.includes(".table-scroll:focus-visible"), "the region shows visible focus");
      assert.ok(!reply.body.includes("body{overflow-x"), "the page itself never scrolls sideways");
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The Tasks-specific phone reflow markup
// ---------------------------------------------------------------------------

describe("workspace lists: the phone reflow hooks", () => {
  it("marks only the Tasks table for the phone grid and keeps every field in its own cell", async () => {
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
      // One table, one header row, one body row, one copy of each stored field.
      assert.equal(main.match(/<table/g)?.length, 1, "one table");
      assert.equal(main.match(/<thead role="rowgroup">/g)?.length, 1, "one header row group");
      assert.equal(main.match(/<tr role="row">/g)?.length, 2, "one header and one body row");
      assert.match(main, /<table class="tasks-table" role="table">/);
      assert.match(main, /<tbody role="rowgroup">/);
      assert.equal(main.match(/role="columnheader"/g)?.length, 5, "five columnheader roles");
      assert.equal(main.match(/role="cell"/g)?.length, 5, "five cell roles");
      const row = rowsOf(main)[0];
      assert.deepEqual(textsOf(row), ["Renew", "Open", "Sam", "Tue 29 Feb 2028 Overdue", "A"]);
      assert.deepEqual(labelsOf(row), ["Owner", "Due date", "Client"]);
      assert.match(row[3], /<time datetime="2028-02-29">Tue 29 Feb 2028<\/time>/);
      assert.deepEqual(badgesOf(row[3]), [{ label: "Overdue", tone: "danger" }]);
      assert.deepEqual(linkOf(row[0]), { href: `/tasks/${task.id}`, text: "Renew" });
      assert.deepEqual(linkOf(row[4]), { href: `/clients/${a.clientId}`, text: "A" });
      for (const hook of ["cell-title", "cell-status", "cell-owner", "cell-due", "cell-client"]) {
        assert.equal(main.match(new RegExp(`class="cell ${hook}"`, "g"))?.length, 1, `${hook} appears once`);
      }
      // A missing owner and due date each show a visible em dash named Not set.
      const blank = await app.store.createTask({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "Blank",
        status: "open",
      });
      const second = rowsOf(mainOf((await send(app.origin, { path: "/tasks?sort=title" })).body));
      const missing = second.find((one) => linkOf(one[0]).text === "Blank")!;
      assert.deepEqual(marksOf(missing[2]), ["Not set:\u2014"]);
      assert.deepEqual(marksOf(missing[3]), ["Not set:\u2014"]);
      assert.ok(blank.id !== "");
      // The other two families keep their untouched native table markup.
      await app.store.createItem({
        clientId: a.clientId,
        engagementId: a.engagementId,
        kind: "decision",
        title: "An item",
      });
      await app.store.createMeeting({
        clientId: a.clientId,
        engagementId: a.engagementId,
        title: "A meeting",
        date: "2028-02-29",
      });
      for (const family of ["items", "meetings"] as const) {
        const page = mainOf((await send(app.origin, { path: `/${family}` })).body);
        assert.ok(!page.includes("tasks-table"), `${family} carries no Tasks phone hook`);
        assert.ok(!page.includes('role="cell"'), `${family} keeps its native table semantics`);
        assert.ok(!page.includes("phone-label"), `${family} carries no phone label`);
        assert.match(page, /<div class="table-scroll" role="region"/);
      }
    } finally {
      await app.close();
    }
  });
});
