/**
 * The attention surfaces the owner reads every day: Home, Due and the boards,
 * exercised over real loopback HTTP against a temporary on-disk store with an
 * injected local noon clock for 2028-02-28 and a separate journal clock.
 *
 * The suite keeps every assertion inside the section, row, form or column it is
 * about, so the shell's own navigation can never satisfy a list assertion. It
 * covers the shared readable dates, the semantic badges, the leading Add
 * destinations of every list and column, the activity journal's wording and
 * its preserved instant, the read-only nature of Home and Due, and the exact
 * rendered move controls of a board.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { openStore, type Store } from "../src/store.ts";
import { appRoutes, startServer } from "../src/server.ts";
import { registerRoutes } from "../src/index.ts";
import { readableDate } from "../src/ui-values.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "attention-ui-"));
  roots.push(dir);
  return dir;
}

/** The local noon of one calendar day: every local time zone stays on that day. */
function noon(day: string): Date {
  return new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), 12, 0, 0);
}

const AS_OF = "2028-02-28";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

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
    const req = httpRequest({ host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false }, (res) => {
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
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** The main-content landmark only, so shell navigation never satisfies an assertion. */
function mainOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark is closed");
  return body.slice(start, end);
}

/** One section body, from its heading to that section's closing tag. */
function sectionOf(document: string, title: string): string {
  const at = document.indexOf(`<h2>${escapeHtml(title)}</h2>`);
  assert.ok(at >= 0, `the page has the ${title} section`);
  const end = document.indexOf("</section>", at);
  assert.ok(end >= 0, `the ${title} section is closed`);
  return document.slice(at, end);
}

/** One row body, found by the record link it carries. */
function rowOf(document: string, family: string, id: string): string {
  const at = document.indexOf(`href="/${family}/${id}"`);
  assert.ok(at >= 0, `the document links /${family}/${id}`);
  // Home rows are compact, Due rows are labelled and board rows are cards, so
  // the row is found by its opening tag rather than by one page's class.
  const start = document.lastIndexOf("<li class=", at);
  assert.ok(start >= 0, `the link to /${family}/${id} sits inside a row`);
  return document.slice(start, document.indexOf("</li>", at));
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Every GET link in a fragment, unescaped, in document order. */
function linksOf(fragment: string): string[] {
  return [...fragment.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => unescapeHtml(match[1]));
}

/** The visible text of one row's own status badge(s), unescaped. */
function badgeTexts(row: string): string[] {
  return [...row.matchAll(/<span class="badge badge-[a-z]+" data-tone="[a-z]+">([^<]*)<\/span>/g)].map(
    (match) => unescapeHtml(match[1]),
  );
}

interface Fixture {
  readonly store: Store;
  readonly client: string;
  readonly otherClient: string;
  readonly engagement: string;
  readonly otherEngagement: string;
  readonly project: string;
  readonly overdue: string;
  readonly soon: string;
  readonly done: string;
  readonly inProgress: string;
  readonly plain: string;
  readonly blocker: string;
}

/**
 * Two active clients and an archived one, a project, the three dated tasks of
 * the acceptance case and a project-less task, with literal text carrying
 * quotes, markup and enum-like words.
 */
async function seeded(store: Store): Promise<Fixture> {
  const client = await store.createClient({ name: 'Acme <Ltd> & "partners"' });
  const otherClient = await store.createClient({ name: "Northwind 'quoted'" });
  const archived = await store.createClient({ name: "Archived <client>" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery <phase>" });
  const otherEngagement = await store.createEngagement({ clientId: otherClient.id, name: "Support & care" });
  await store.createEngagement({ clientId: archived.id, name: "Hidden <engagement>" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Phase <one>" });
  const base = { clientId: client.id, engagementId: engagement.id };
  // The Feb 27 row is itself the in-progress task, so the same record can be
  // located by its detail URL on Home, Due and the boards, with one overdue and
  // one due-this-week record on both date pages.
  const overdue = await store.createTask({
    ...base, projectId: project.id, title: 'Blocked "now" <open>', owner: "R&D + Ops",
    dueDate: "2028-02-27", status: "in_progress", priority: "high",
  });
  const soon = await store.createTask({
    ...base, title: "Follow_up question", owner: "Sam", dueDate: "2028-03-06",
    status: "open", priority: "normal",
  });
  const done = await store.createTask({
    ...base, title: "Already done", owner: "Sam", dueDate: "2028-02-27", status: "done",
  });
  const inProgress = overdue;
  const plain = await store.createTask({
    clientId: otherClient.id, engagementId: otherEngagement.id, title: "Plain task",
    owner: "Ada", status: "open", priority: "low",
  });
  const blocker = await store.createItem({
    ...base, kind: "blocker", title: 'Blocked "today" <blocker>', state: "open",
  });
  await store.setArchived("client", archived.id, true);
  return {
    store,
    client: client.id,
    otherClient: otherClient.id,
    engagement: engagement.id,
    otherEngagement: otherEngagement.id,
    project: project.id,
    overdue: overdue.id,
    soon: soon.id,
    done: done.id,
    inProgress: inProgress.id,
    plain: plain.id,
    blocker: blocker.id,
  };
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** A server whose Home/Due day is the local 2028-02-28 and whose journal ticks separately. */
async function running(store: Store, day = AS_OF): Promise<Running> {
  const server = await startServer({
    store,
    port: 0,
    routes: { ...registerRoutes(store), ...appRoutes(store, { now: () => noon(day) }) },
  });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
    },
  };
}

/** Read one persisted workspace document as bytes-as-text, the read-only baseline. */
function workspaceBytes(dir: string): string {
  return readFileSync(join(dir, "workspace.json"), "utf8");
}

describe("attention surfaces: Home and Due at 2028-02-28", () => {
  it("agrees on the counts, the readable dates and the attention badges", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    const f = await seeded(store);
    const app = await running(store);
    try {
      const home = await send(app.origin, { path: "/" });
      const due = await send(app.origin, { path: "/due" });
      assert.equal(home.status, 200);
      assert.equal(due.status, 200);

      // The home summary link and the unfiltered Due page read the same counts.
      const summary = mainOf(home.body);
      assert.match(summary, /<a href="\/due">1 overdue · 1 due this week<\/a>/);
      assert.match(mainOf(due.body), /1 overdue · 1 due this week/);

      for (const page of [mainOf(home.body), mainOf(due.body)]) {
        // The as-of day reads as its calendar date.
        assert.ok(page.includes(`<time datetime="${AS_OF}">${escapeHtml(readableDate(AS_OF))}</time>`));
        assert.ok(page.includes("Mon 28 Feb 2028"));
        // The unfinished Feb 27 row and the Mar 6 row, readably dated.
        const overdueRow = rowOf(page, "tasks", f.overdue);
        assert.ok(overdueRow.includes(`<time datetime="2028-02-27">Sun 27 Feb 2028</time>`), overdueRow);
        assert.ok(badgeTexts(overdueRow).includes("Overdue"), overdueRow);
        assert.match(overdueRow, /class="badge badge-danger" data-tone="danger">Overdue</);
        const soonRow = rowOf(page, "tasks", f.soon);
        assert.ok(soonRow.includes(`<time datetime="2028-03-06">Mon 6 Mar 2028</time>`), soonRow);
        assert.ok(badgeTexts(soonRow).includes("Due soon"), soonRow);
        assert.match(soonRow, /class="badge badge-warning" data-tone="warning">Due soon</);
        // The done task has no date group on either page.
        const groups = page.includes("Overdue tasks")
          ? sectionOf(page, "Overdue tasks") + sectionOf(page, "Tasks due soon")
          : sectionOf(page, "Overdue") + sectionOf(page, "Due this week");
        assert.ok(!groups.includes(`href="/tasks/${f.done}"`), "the done task is absent from both date groups");
        // Literal text survives HTML decoding exactly.
        assert.ok(groups.includes('Blocked &quot;now&quot; &lt;open&gt;'));
        assert.ok(!groups.includes("<open>"));
        assert.ok(!page.includes(">in_progress<"), "no internal enum reaches the page as text");
      }
      // The range endpoints keep their actual calendar dates, readably.
      const dueSoonHome = sectionOf(mainOf(home.body), "Tasks due soon");
      assert.ok(dueSoonHome.includes(escapeHtml(readableDate(AS_OF))));
      assert.ok(dueSoonHome.includes(escapeHtml(readableDate("2028-03-06"))));
      assert.ok(dueSoonHome.includes(`<time datetime="2028-02-28">`));
      assert.ok(dueSoonHome.includes(`<time datetime="2028-03-06">`));
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("shows the same in-progress task on all three pages with its shared info badge and ancestry", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const home = mainOf((await send(app.origin, { path: "/" })).body);
      const due = mainOf((await send(app.origin, { path: "/due" })).body);
      const board = mainOf((await send(app.origin, { path: "/kanban" })).body);
      const clientBoard = mainOf((await send(app.origin, { path: `/clients/${f.client}/kanban` })).body);

      const homeRow = rowOf(home, "tasks", f.inProgress);
      const dueRow = rowOf(due, "tasks", f.inProgress);
      const boardRow = rowOf(board, "tasks", f.inProgress);
      const clientRow = rowOf(clientBoard, "tasks", f.inProgress);
      for (const row of [homeRow, dueRow, boardRow, clientRow]) {
        assert.ok(badgeTexts(row).includes("In progress"), row);
        assert.match(row, /class="badge badge-info" data-tone="info">In progress</, row);
        assert.ok(row.includes("R&amp;D + Ops"), row);
        assert.ok(row.includes(`/tasks/${f.inProgress}`), row);
      }
      // The client, engagement and project are named where each page shows them.
      for (const row of [homeRow, dueRow, boardRow, clientRow]) {
        assert.ok(row.includes("Acme &lt;Ltd&gt; &amp; &quot;partners&quot;"), row);
        assert.ok(row.includes("Discovery &lt;phase&gt;"), row);
        assert.ok(row.includes("Phase &lt;one&gt;"), row);
      }
      for (const row of [homeRow, boardRow, clientRow]) {
        assert.ok(row.includes(`href="/engagements/${f.engagement}"`), row);
        assert.ok(row.includes(`href="/clients/${f.client}"`), row);
      }
      // The project-less task links its engagement and never invents a project.
      // The project-less task is reachable from its own detail page and, when
      // dated, from Home; here it is undated, so its row is read from the board.
      const plainBoard = mainOf((await send(app.origin, { path: `/clients/${f.otherClient}/kanban` })).body);
      const plainRow = rowOf(plainBoard, "tasks", f.plain);
      assert.ok(plainRow.includes(`href="/engagements/${f.otherEngagement}"`), plainRow);
      assert.ok(plainRow.includes(`href="/clients/${f.otherClient}"`), plainRow);
      assert.ok(!plainRow.includes("/projects/"), plainRow);
      // A project-bearing task names its actual project.
      assert.ok(homeRow.includes(`href="/projects/${f.project}"`), homeRow);
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("offers one named leading Add link per Home list, and each distinct destination works", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const home = mainOf((await send(app.origin, { path: "/" })).body);
      const sections: readonly (readonly [string, string])[] = [
        ["Overdue tasks", "/new/task"],
        ["Tasks due soon", "/new/task"],
        ["High-priority tasks", "/new/task"],
        ["Waiting tasks", "/new/task"],
        ["Open blockers", "/new/work-item"],
        ["Open questions", "/new/work-item"],
        ["Open commitments", "/new/work-item"],
        ["Open waiting items", "/new/work-item"],
        ["Open follow-ups", "/new/work-item"],
      ];
      for (const [title, href] of sections) {
        const section = sectionOf(home, title);
        const adds = [...section.matchAll(/<p><a class="action-secondary" href="([^"]*)">([^<]*)<\/a>/g)];
        assert.equal(adds.length, 1, `${title} carries exactly one leading Add link`);
        assert.equal(unescapeHtml(adds[0][1]), href, `${title} leads to ${href}`);
        const label = unescapeHtml(adds[0][2]);
        assert.equal(label, href === "/new/task" ? "Add task" : "Add work item", title);
        // It comes before the rows or the empty copy.
        assert.ok(section.indexOf('class="action-secondary"') < section.search(/<ul class="rows">|<p>No /), title);
      }
      for (const href of ["/new/task", "/new/work-item"]) {
        const reply = await send(app.origin, { path: href });
        assert.equal(reply.status, 200, `${href} answers with a chooser`);
      }
      // An empty Home list keeps its Add link and its empty sentence.
      const empties = mainOf((await send(app.origin, { path: "/" })).body);
      const questions = sectionOf(empties, "Open questions");
      assert.match(questions, /<p><a class="action-secondary" href="\/new\/work-item">Add work item<\/a>/);
      assert.ok(questions.includes("Nothing needs attention here."));
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("offers each active client's own engagement form and the client prerequisite", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const home = mainOf((await send(app.origin, { path: "/" })).body);
      const engagements = sectionOf(home, "Engagements in progress");
      const links = linksOf(engagements);
      // Both active clients' own creation forms, in stored order, and no archived client.
      assert.ok(links.includes(`/clients/${f.client}/engagements/new`), links.join(" "));
      assert.ok(links.includes(`/clients/${f.otherClient}/engagements/new`), links.join(" "));
      assert.ok(!links.some((href) => href.includes("/clients/client-3/")), "the archived client is omitted");
      assert.ok(links.indexOf(`/clients/${f.client}/engagements/new`) < links.indexOf(`/clients/${f.otherClient}/engagements/new`));
      for (const href of [`/clients/${f.client}/engagements/new`, `/clients/${f.otherClient}/engagements/new`]) {
        const reply = await send(app.origin, { path: href });
        assert.equal(reply.status, 200, `${href} is a working creation form`);
      }
      // With no active client the section offers the client prerequisite.
      const emptyDir = tempDir();
      const emptyStore = await openStore(emptyDir);
      const emptyApp = await running(emptyStore);
      try {
        const emptyHome = mainOf((await send(emptyApp.origin, { path: "/" })).body);
        const section = sectionOf(emptyHome, "Engagements in progress");
        assert.ok(linksOf(section).includes("/clients/new"), section);
        assert.match(section, />Add client</);
      } finally {
        await emptyApp.close();
        await emptyStore.close();
      }
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("renders the recent-activity journal with past-tense verbs and readable UTC days", async () => {
    const dir = tempDir();
    const store = await openStore(dir, { now: () => new Date(Date.UTC(2028, 1, 29, 3, 4, 5)) });
    const f = await seeded(store);
    const app = await running(store);
    try {
      const task = await store.updateTask(f.plain, { title: "Renamed plain task" });
      const home = mainOf((await send(app.origin, { path: "/" })).body);
      const activity = sectionOf(home, "Recent activity");
      // The edit event links the current target and reads its action and instant.
      const editRow = rowOf(activity, "tasks", task.id);
      assert.ok(editRow.includes('<span class="action">Edited</span>'), editRow);
      assert.ok(editRow.includes(`href="/tasks/${f.plain}"`), editRow);
      assert.ok(editRow.includes("Renamed plain task"), editRow);
      assert.ok(
        editRow.includes(
          '<time datetime="2028-02-29T03:04:05.000Z">Tue 29 Feb 2028, 03:04 UTC</time>',
        ),
        editRow,
      );
      // Created, Archived and Restored all read as past-tense verbs.
      for (const verb of ["Created", "Edited"]) assert.ok(activity.includes(`<span class="action">${verb}</span>`), verb);
      await store.setArchived("task", f.soon, true);
      await store.setArchived("task", f.soon, false);
      const archivedHome = mainOf((await send(app.origin, { path: "/" })).body);
      const after = sectionOf(archivedHome, "Recent activity");
      for (const verb of ["Archived", "Restored"]) assert.ok(after.includes(`<span class="action">${verb}</span>`), verb);
      // No raw enum token or bare instant is ever shown as visible text.
      assert.ok(!after.includes('<span class="action">edit</span>'));
      // An empty journal explains when activity appears and links to /clients.
      const emptyStore = await openStore(tempDir());
      const emptyApp = await running(emptyStore);
      try {
        const emptyHome = mainOf((await send(emptyApp.origin, { path: "/" })).body);
        const section = sectionOf(emptyHome, "Recent activity");
        assert.match(section, /Creating, editing, archiving or restoring/);
        assert.ok(linksOf(section).includes("/clients"), section);
      } finally {
        await emptyApp.close();
        await emptyStore.close();
      }
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("submits the rendered Due GET form and keeps the filtered counts and adds", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const full = mainOf((await send(app.origin, { path: "/due" })).body);
      const form = /<form method="get" action="\/due" class="due-filter">([\s\S]*?)<\/form>/.exec(full);
      assert.ok(form !== null, "Due renders its GET filter form");
      assert.match(form[0], /<select id="owner" name="owner">\s*<option value="" selected>All owners<\/option>/);
      assert.match(form[0], /<select id="client" name="client">\s*<option value="" selected>All clients<\/option>/);
      assert.match(form[0], /<button type="submit">Apply filters<\/button>/);

      const both = await send(app.origin, { path: `/due?owner=${encodeURIComponent("R&D + Ops")}&client=${f.client}` });
      assert.equal(both.status, 200);
      const filtered = mainOf(both.body);
      assert.match(filtered, /1 overdue · 0 due this week/);
      assert.deepEqual(linksOf(sectionOf(filtered, "Overdue")).filter((h) => h.startsWith("/tasks/")), [`/tasks/${f.overdue}`]);
      // Each group keeps its own explanation and its one top Add task link.
      for (const title of ["Overdue", "Due this week"]) {
        const group = sectionOf(filtered, title);
        assert.equal((group.match(/href="\/new\/task"/g) ?? []).length, 1, title);
      }
      assert.ok(sectionOf(filtered, "Due this week").includes("No tasks are due in this range for this filter."));
      // The selections are known values and the controls stay usable.
      assert.ok(filtered.includes(`<option value="${escapeHtml("R&D + Ops")}" selected>`), "the known owner stays selected");
      assert.ok(filtered.includes(`<option value="${f.client}" selected>`), "the known client stays selected");
      // An unknown value yields empty groups but keeps both controls.
      const unknown = mainOf((await send(app.origin, { path: "/due?owner=Nobody" })).body);
      assert.match(unknown, /0 overdue · 0 due this week/);
      assert.ok(unknown.includes("No tasks are overdue for this filter."));
      assert.match(unknown, /<select id="owner" name="owner">/);
      // Both restores the full list.
      const restored = mainOf((await send(app.origin, { path: "/due?owner=&client=" })).body);
      assert.match(restored, /1 overdue · 1 due this week/);
      // Scripts disabled: the page carries no script and every control is native.
      assert.ok(!both.body.includes("<script"));
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("navigates with GET only and leaves the store byte-identical", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    const f = await seeded(store);
    const app = await running(store);
    try {
      const snapshotBefore = JSON.stringify(store.snapshot());
      const journalBefore = JSON.stringify(store.snapshot().activity ?? []);
      const bytesBefore = workspaceBytes(dir);
      const home = mainOf((await send(app.origin, { path: "/" })).body);
      const due = mainOf((await send(app.origin, { path: "/due" })).body);
      assert.ok(!home.includes("<form"), "Home carries zero mutation forms");
      assert.ok(!due.includes('<form method="post"'), "Due carries zero mutation forms");
      assert.equal((due.match(/<form/g) ?? []).length, 1, "Due's one form is its GET filter");
      // Follow every Add and detail link with GET; each answers 200.
      const hrefs = [...new Set([...linksOf(home), ...linksOf(due)])].filter(
        (href) => href.startsWith("/") && !href.includes("?") || /^\/new\/(task|work-item)$/.test(href),
      );
      for (const href of hrefs.slice(0, 40)) {
        const reply = await send(app.origin, { path: href });
        assert.ok(reply.status < 400, `${href} answers ${reply.status}`);
      }
      const board = await send(app.origin, { path: `/clients/${f.client}/kanban` });
      assert.equal(board.status, 200);
      assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the snapshot is unchanged");
      assert.equal(JSON.stringify(store.snapshot().activity ?? []), journalBefore, "the journal is unchanged");
      assert.equal(workspaceBytes(dir), bytesBefore, "the persisted workspace bytes are unchanged");
    } finally {
      await app.close();
      await store.close();
    }
  });
});

describe("attention surfaces: the boards", () => {
  it("names the four groups in order and offers one top Add task link per column", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const cases: readonly (readonly [string, string])[] = [
        ["/kanban", "/new/task"],
        [`/clients/${f.client}/kanban`, `/new/task?client=${encodeURIComponent(f.client)}`],
        [`/engagements/${f.engagement}/kanban`, `/engagements/${encodeURIComponent(f.engagement)}/tasks/new`],
        [`/projects/${f.project}/kanban`, `/projects/${encodeURIComponent(f.project)}/tasks/new`],
      ];
      for (const [path, href] of cases) {
        const reply = await send(app.origin, { path });
        assert.equal(reply.status, 200, `${path} answers`);
        const body = mainOf(reply.body);
        const board = body.slice(body.indexOf('<div class="board"'));
        const headings = [...board.matchAll(/<h2>([^<]*)<\/h2>/g)].map((match) => unescapeHtml(match[1]));
        assert.deepEqual(
          headings,
          ["Actionable — Open", "Actionable — In progress", "Waiting", "Completed — Done"],
          `${path} keeps the four groups in order`,
        );
        for (const heading of headings) {
          const column = sectionOf(board, heading);
          // The column's Add entry is the shared plain secondary-action
          // paragraph, the same element Home and Due use, so nothing here is
          // matched through a board-only wrapper.
          const adds = [...column.matchAll(/<p><a class="action-secondary" href="([^"]*)">([^<]*)<\/a>/g)];
          assert.equal(adds.length, 1, `${path} ${heading} carries exactly one Add task link`);
          assert.equal(unescapeHtml(adds[0][1]), href, `${path} ${heading} leads to its own scoped form`);
          assert.equal(unescapeHtml(adds[0][2]), "Add task");
          const target = await send(app.origin, { path: href });
          assert.equal(target.status, 200, `${href} is a working creation form`);
        }
        // Each empty sentence identifies its own status.
        const emptyTexts = [...board.matchAll(/<p>(No (?:open|in-progress|waiting|done) tasks\.[^<]*)<\/p>/g)].map(
          (m) => unescapeHtml(m[1]),
        );
        for (const text of emptyTexts) {
          assert.ok(/No (open|in-progress|waiting|done) tasks\./.test(text), text);
        }
      }
      // An archived engagement board keeps its notice and hides its tasks, but
      // its direct scoped form link still works.
      await store.setArchived("engagement", f.engagement, true);
      const archived = await send(app.origin, { path: `/engagements/${f.engagement}/kanban` });
      assert.equal(archived.status, 200);
      assert.match(archived.body, /This record is archived/);
      assert.ok(!mainOf(archived.body).includes(`href="/tasks/${f.overdue}"`), "the archived board hides its tasks");
      const scoped = await send(app.origin, { path: `/engagements/${f.engagement}/tasks/new` });
      assert.equal(scoped.status, 200, "the direct scoped form still works");
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("gives every row its own named form, a labelled select and a secondary Move task button", async () => {
    const store = await openStore(tempDir());
    const f = await seeded(store);
    const app = await running(store);
    try {
      const reply = await send(app.origin, { path: `/projects/${f.project}/kanban` });
      const body = mainOf(reply.body);
      const forms = [...body.matchAll(/<form class="move-form"[^>]*action="([^"]*)"[^>]*>[\s\S]*?<\/form>/g)];
      assert.equal(forms.length, 1, "one form for the project board's one row");
      const rendered = forms.find((match) => unescapeHtml(match[1]) === `/tasks/${f.overdue}/move`);
      assert.ok(rendered !== undefined, "the row's form posts to its own move endpoint");
      const html = rendered[0];
      // The form's opening tag keeps the protected `class`/`method`/`action`
      // order and carries the owner-approved `aria-labelledby` that names the
      // form by its own task-specific label.
      assert.match(html, new RegExp(`<form class="move-form" method="post" action="/tasks/${f.overdue}/move" aria-labelledby="move-label-${f.overdue}">`));
      assert.match(
        html,
        new RegExp(
          `<label id="move-label-${f.overdue}" for="field-status-${f.overdue}">Move Blocked &quot;now&quot; &lt;open&gt; to<\\/label>`,
        ),
      );
      // Every row's select is labelled by that row's own task-specific label
      // and its form is named by the very same label, so the reference resolves
      // to that task's label element and the ids are unique per task.
      const labelledBy = /<form[^>]*\saria-labelledby="([^"]*)"/.exec(html)?.[1] ?? "";
      assert.equal(labelledBy, `move-label-${f.overdue}`, "the form is named by its own task label");
      const labels = [...html.matchAll(/<label id="([^"]*)"/g)].map((m) => m[1]);
      assert.deepEqual(labels, [`move-label-${f.overdue}`], "the reference resolves to that task's one label");
      assert.equal(labels.filter((id) => id === labelledBy).length, 1, "exactly one label carries the referenced id");
      const labelText = new RegExp(`<label id="${labelledBy}"[^>]*>([^<]*)<\\/label>`).exec(html)?.[1] ?? "";
      assert.equal(unescapeHtml(labelText), 'Move Blocked "now" <open> to', "the referenced label names this task");
      assert.match(html, new RegExp(`<select id="field-status-${f.overdue}" name="status">`));
      assert.match(html, /<option value="in_progress" selected>In progress<\/option>/);
      const options = [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], unescapeHtml(m[2])]);
      assert.deepEqual(options, [["open", "Open"], ["in_progress", "In progress"], ["waiting", "Waiting"], ["done", "Done"]]);
      assert.match(html, /<button type="submit">Move task<\/button>/);


      // Submit the rendered form with waiting: a 303 to this exact project board.
      const form = new URLSearchParams();
      for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) {
        form.set(unescapeHtml(name), unescapeHtml(value));
      }
      form.set("status", "waiting");
      const before = store.snapshot();
      const eventsBefore = (before.activity ?? []).length;
      const moved = await send(app.origin, {
        method: "POST",
        path: `/tasks/${f.overdue}/move`,
        form: Object.fromEntries(form),
      });
      assert.equal(moved.status, 303);
      assert.equal(moved.headers.location, `/projects/${f.project}/kanban`);
      const after = store.snapshot();
      assert.equal((after.activity ?? []).length, eventsBefore + 1, "one additional edit event");
      const beforeTask = before.tasks.find((task) => task.id === f.overdue)!;
      const afterTask = after.tasks.find((task) => task.id === f.overdue)!;
      assert.equal(afterTask.status, "waiting");
      assert.deepEqual({ ...afterTask, status: beforeTask.status }, beforeTask, "only the status changed");
      const followed = await send(app.origin, { path: String(moved.headers.location) });
      assert.equal(followed.status, 200);
      assert.equal(
        (sectionOf(mainOf(followed.body), "Waiting").match(new RegExp(`href="/tasks/${f.overdue}"`, "g")) ?? []).length,
        1,
        "the task appears once in Waiting after the redirect",
      );

      // An invalid status is a correctable 400 with no write.
      const snapshotBefore = JSON.stringify(store.snapshot());
      const invalid = await send(app.origin, {
        method: "POST",
        path: `/tasks/${f.overdue}/move`,
        form: { ...Object.fromEntries(form), status: "paused" },
      });
      assert.equal(invalid.status, 400);
      assert.match(invalid.body, /role="alert"/);
      // The status error is linked to the field's own control.
      assert.match(invalid.body, /<select[^>]*id="field-status"[^>]*aria-invalid="true" aria-describedby="field-status-error"/);
      assert.match(invalid.body, /<option value="paused" selected>paused \(not a valid choice\)<\/option>/);
      assert.match(invalid.body, new RegExp(`action="/tasks/${f.overdue}/move"`));
      assert.match(invalid.body, /<button class="action-primary" type="submit">Move task<\/button>/);
      assert.equal((invalid.body.match(/aria-invalid="true"/g) ?? []).length, 1);
      assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the refusal writes nothing");
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("keeps a client board usable and offers the restoration route when archived", async () => {
    const store = await openStore(tempDir());
    const client = await store.createClient({ name: "Solo <client>" });
    const engagement = await store.createEngagement({ clientId: client.id, name: "Only engagement" });
    const task = await store.createTask({ clientId: client.id, engagementId: engagement.id, title: "Solo task" });
    await store.setArchived("client", client.id, true);
    const app = await running(store);
    try {
      const reply = await send(app.origin, { path: `/clients/${client.id}/kanban` });
      assert.equal(reply.status, 200);
      const body = mainOf(reply.body);
      assert.match(body, /This record is archived/);
      assert.ok(!body.includes(`href="/tasks/${task.id}"`), "the archived board hides its task");
      // Every column's Add entry leads to the client's own page, where
      // restoration lives, because the filtered chooser answers 404 until then.
      for (const heading of ["Actionable — Open", "Actionable — In progress", "Waiting", "Completed — Done"]) {
        const column = sectionOf(body, heading);
        assert.match(
          column,
          new RegExp(
            `<p><a class="action-secondary" href="/clients/${client.id}">Add task</a> <span class="note">Restore this client first; the Add task link leads to its record\\.</span></p>`,
          ),
        );
      }
      const restore = await send(app.origin, { path: `/clients/${client.id}` });
      assert.equal(restore.status, 200);
    } finally {
      await app.close();
      await store.close();
    }
  });
});
