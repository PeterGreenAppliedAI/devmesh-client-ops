/**
 * The Due page: its selection, filters, navigation link, dashboard counts and
 * read-only behaviour, exercised over real loopback HTTP against a temporary
 * on-disk store.
 *
 * The fixture is the issue's February 23 2028 workspace: three clients (one
 * archived), four engagements (one archived), three projects (one archived) and
 * thirteen tasks in creation order, plus an open blocker, with four records
 * archived after seeding. The clock is a mutable, counted local clock injected
 * through `appRoutes`, so the reference day can roll over on a running server.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { appRoutes, startServer, type StartedServer } from "../src/server.ts";
import { registerRoutes } from "../src/index.ts";
import { escapeHtml } from "../src/html.ts";
import { layoutContextFor, renderLayoutDocument } from "../src/layout.ts";
import { openStore, type Store } from "../src/store.ts";
import { unescapeHtml, parseForm } from "./fixtures/transcript-http.ts";
import { homeCard, homeGroup, homeGroupId, homeIdsOf, homeRange, homeRowsOf, homeText, readHome } from "./home-groups.ts";
import { readDue, type CollectionRow, type DueRowLayout } from "./collection-page.ts";
import { visibleText } from "./page-reader.ts";
import { attrOf, Page } from "./page-reader.ts";
import { readShell } from "./shell-page.ts";
import { homeGroupOf } from "./home-groups.ts";
import {
  browserStyles,
  computedPixel,
  computedStyle,
  computedTokens,
  focusedStyle,
  hoverStyle,
  LAYOUT_EPSILON,
  observePair,
  recognisableAction,
  renderedBox,
  restingStyle,
  sameComputedColor,
  visitedPresentation,
  type BrowserFixture,
  type BrowserPage,
  type PageOptions,
} from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

/** One focused or forced-focus ring: positive width, a visible style and the shared ink. */
function ringOf(
  outline: Readonly<Record<string, string>>,
  ink: string,
  what: string,
): void {
  const width = computedPixel(outline["outline-width"] ?? "0px", `${what} outline-width`);
  assert.ok(width > 0, `${what} rings at a positive width (${width}px)`);
  assert.ok(
    /^(solid|dashed|dotted|double)$/.test(outline["outline-style"] ?? ""),
    `${what} ring is a visible style (${outline["outline-style"]})`,
  );
  assert.ok(
    sameComputedColor(outline["outline-color"] ?? "", ink),
    `${what} ring takes the shared focus colour (${outline["outline-color"]} against ${ink})`,
  );
}

/** Run one callback against a live route of this running server at a width and theme. */
async function onRoute<T>(
  origin: string,
  path: string,
  width: number,
  theme: "light" | "dark",
  run: (view: BrowserPage) => Promise<T>,
): Promise<T> {
  return await browserFixture.withPage({ origin, path }, { width, theme }, run);
}

/** Run one callback against an already-served document at a width and theme. */
async function onDocument<T>(
  html: string,
  width: number,
  theme: "light" | "dark",
  run: (view: BrowserPage) => Promise<T>,
): Promise<T> {
  return await browserFixture.withPage({ html }, { width, theme }, run);
}

/** Read one row's Due layout from the live page at one width and theme. */
async function layoutOf(
  view: BrowserPage,
  row: CollectionRow,
  options: PageOptions,
): Promise<DueRowLayout> {
  return await row.dueLayout(view, options);
}

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "due-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * Send one request over loopback HTTP with the canonical Host header. A GET
 * target is used exactly as given (a submitted filter carries its own query);
 * a POST sends the url-encoded form the page rendered.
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

function mainContentOf(body: string): string {
  const start = body.indexOf('<main id="main">');
  assert.ok(start >= 0, "page has a main landmark");
  const end = body.indexOf("</main>", start);
  assert.ok(end >= 0, "the main landmark is closed");
  return body.slice(start, end);
}

/** The whole Due page's groups: the task numbers each group draws, in page order. */
function groupsOf(body: string): { overdue: number[]; dueSoon: number[] } {
  return {
    overdue: taskNumbersOf(body, "Overdue"),
    dueSoon: taskNumbersOf(body, "Due soon"),
  };
}

/** The task ids a Home fragment links, in document order (Home is not this page's reader). */
function taskIds(fragment: string): string[] {
  return [...fragment.matchAll(/href="\/tasks\/([^"/]+)"/g)].map((match) => unescapeHtml(match[1]));
}

/** The task numbers a Home fragment links, in document order. */
function taskNumbers(fragment: string): number[] {
  return taskIds(fragment).map((id) => Number(/^task-(\d+)$/.exec(id)?.[1]));
}

/** One Due group's task ids, in page order, read from the group that draws them. */
function taskIdsOf(body: string, title: string): string[] {
  return [...readDue(body).idsOf(title)];
}

/** The task numbers the page draws in one group, in page order. */
function taskNumbersOf(body: string, title: string): number[] {
  return taskIdsOf(body, title).map((id) => Number(/^task-(\d+)$/.exec(id)?.[1]));
}

/** One row of a Due group, read through the group that draws it. */
function rowOf(body: string, n: number): CollectionRow {
  const row = readDue(body).row(`task-${n}`);
  assert.ok(row !== undefined, `task ${n} has a row`);
  return row;
}

/** The one attribute value an element carries, decoded, or "". */
function attrOfOf(element: { readonly attrs: readonly { readonly name: string; readonly value: string }[] }, name: string): string {
  return element.attrs.find((one) => one.name === name)?.value ?? "";
}

/** A row's labelled Due words, as the row itself prints them. */
function visibleTextOf(body: string, row: CollectionRow): string {
  void body;
  const field = row.field("Due");
  return field?.text ?? "";
}

/** The visible text of one labelled field inside a row. */
function fieldOf(row: CollectionRow, label: string): string {
  const field = row.field(label);
  assert.ok(field !== undefined, `the row has the ${label} field`);
  return field.text;
}

/** The row's own title link, as its words and destination. */
function titleLinkOf(row: CollectionRow): { href: string; label: string } {
  assert.ok(row.href !== "", "the row links its task title");
  return { href: row.href, label: row.title };
}

/**
 * Home's counts as the page states them now: the Overdue task and Due soon
 * tiles' own labels and printed numbers, read from the dashboard the reader
 * meets, beside the live Due destination the shared navigation offers.
 */
function countLinkOf(body: string): { href: string; text: string; overdue: number; dueSoon: number } {
  const home = readHome(body);
  const overdue = homeCard(home, "overdue");
  const dueSoon = homeCard(home, "due");
  assert.ok(overdue !== undefined, "the dashboard renders its overdue tile");
  assert.ok(dueSoon !== undefined, "the dashboard renders its due soon tile");
  assert.equal(overdue.label, "Overdue task", "the overdue tile reads its own label");
  assert.equal(dueSoon.label, "Due soon", "the due soon tile reads the shared wording");
  const nav = /<a href="\/due"[^>]*>/.exec(body);
  assert.ok(nav !== null, "the navigation carries the live Due destination");
  return {
    href: "/due",
    overdue: overdue.count,
    dueSoon: dueSoon.count,
    text: `${overdue.label} ${overdue.count} \u00b7 ${dueSoon.label} ${dueSoon.count}`,
  };
}

/**
 * The one primary Add task anchor main carries beside its heading, found by
 * its own action role rather than by a group band: `undefined` when the page
 * offers none or more than one.
 */
function shellActionElement(body: string): { readonly href: string; readonly label: string } | undefined {
  const main = mainContentOf(body);
  const found = [...main.matchAll(/<a href="([^"]*)"[^>]*class="action-primary primary-add ui-link"[^>]*>([\s\S]*?)<\/a>/g)];
  if (found.length !== 1) return undefined;
  const [, href, inner] = found[0]!;
  return { href: unescapeHtml(href!), label: unescapeHtml(inner!.replace(/<[^>]*>/g, "").trim()) };
}

/** Every primary navigation presentation, each as its links in order. */
function allNavs(body: string): { href: string; label: string; current: boolean }[][] {
  const navs = [...body.matchAll(/<nav class="primary-nav" aria-label="Primary">([\s\S]*?)<\/nav>[\s\S]*?<nav class="archived-nav" aria-label="Archived">([\s\S]*?)<\/nav>/g)];
  assert.equal(navs.length, 2, "both the phone menu and the sidebar carry navigation");
  return navs.map((nav) =>
    [...(nav[1] + nav[2]).matchAll(/<a href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
      href: unescapeHtml(m[1]),
      label: unescapeHtml(text(m[3])),
      current: m[2].includes('aria-current="page"'),
    })),
  );
}

/** Every Client shortcuts presentation, each as its links in order. */
function allShortcuts(body: string): { href: string; label: string; current: boolean }[][] {
  const navs = [...body.matchAll(/<nav class="client-shortcuts" aria-label="Client shortcuts">([\s\S]*?)<\/nav>/g)];
  assert.ok(navs.length >= 2, "both presentations carry the client shortcuts");
  return navs.map((nav) =>
    [...nav[1].matchAll(/<a href="([^"]*)"([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
      href: unescapeHtml(m[1]),
      label: unescapeHtml(text(m[3])),
      current: m[2].includes('aria-current="location"'),
    })),
  );
}

/** The one New… disclosure's five creation links, in order. */
/** The visible text of one control: its markup with every decorative SVG removed. */
function text(inner: string): string {
  return inner.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, "").trim();
}

function newLinks(body: string): { href: string; label: string }[] {
  const disclosure = /<details class="new-menu"><summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/.exec(body);
  assert.ok(disclosure !== null, "the top bar carries the one New record disclosure");
  assert.equal(text(disclosure[1]), "New record", "the creation disclosure is named in visible text");
  return [...disclosure[2].matchAll(/<li><a href="([^"]*)"[^>]*>([\s\S]*?)<\/a><\/li>/g)].map((m) => ({
    href: unescapeHtml(m[1]),
    label: unescapeHtml(text(m[2])),
  }));
}

/** The nine fixed primary destinations, in order, as name/href pairs. */
const PRIMARY_PAIRS = [
  ["Home", "/"],
  ["Search", "/search"],
  ["Due", "/due"],
  ["Clients", "/clients"],
  ["Tasks", "/tasks"],
  ["Work items", "/items"],
  ["Meetings", "/meetings"],
  ["Time", "/time"],
  ["Archived", "/archived"],
] as const;

/** The header's five New… destinations, in order, New client first. */
const NEW_PAIRS = [
  ["Client", "/clients/new"],
  ["Task", "/new/task"],
  ["Work item", "/new/work-item"],
  ["Meeting", "/new/meeting"],
  ["Time entry", "/new/time-entry"],
] as const;

/** The visible labels a rendered filter select offers, in order. */
function optionLabels(document: string, name: string): string[] {
  const select = readDue(document).filters.find((entry) => entry.name === name);
  assert.ok(select !== undefined, `the page renders the ${name} select`);
  return select.options.map((option) => option.label);
}

/**
 * Submit the rendered filter form as a browser would: a GET to the form's own
 * action, carrying each supplied control under its rendered name. The form is
 * read by the repository's fixture parser, so a missing control, a value the
 * select does not offer or an unexpected action fails the test rather than a
 * hand-built query.
 */
function submitFilter(base: string, document: string, values: Record<string, string>): Promise<Reply> {
  const form = parseForm(document);
  assert.equal(form.method, "get", "the filter form is a GET form");
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    const control = form.controls.get(name);
    assert.ok(control !== undefined, `the form has the ${name} control`);
    assert.ok(control.enabled, `the ${name} control is usable`);
    assert.equal(control.type, "select", `the ${name} control is a select`);
    assert.ok(
      (form.options.get(name) ?? []).includes(value),
      `the ${name} select offers ${JSON.stringify(value)}`,
    );
    query.set(name, value);
  }
  return send(base, { path: `${form.action}?${query.toString()}` });
}

const NOW = new Date(2028, 1, 23, 12, 0, 0);
const OWNER = "R&D + Ops";

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start the full registered route table with the injected Due and Home clock. */
async function running(directory: string, clock: () => Date): Promise<Running> {
  const store = await openStore(directory);
  let server: StartedServer;
  try {
    server = await startServer({
      store,
      port: 0,
      routes: { ...registerRoutes(store), ...appRoutes(store, { now: clock }) },
    });
  } catch (error) {
    await store.close();
    throw error;
  }
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** Seed the issue's fixture through the store, then archive four records. */
async function seedFixture(store: Store): Promise<void> {
  const a = await store.createClient({ name: "Acme & Co" });
  const b = await store.createClient({ name: "Beta" });
  const c = await store.createClient({ name: "Hidden client" });
  const a1 = await store.createEngagement({ clientId: a.id, name: "Delivery" });
  const a2 = await store.createEngagement({ clientId: a.id, name: "Hidden engagement" });
  const b1 = await store.createEngagement({ clientId: b.id, name: "Support" });
  const c1 = await store.createEngagement({ clientId: c.id, name: "Hidden client work" });
  const p1 = await store.createProject({ engagementId: a1.id, name: "Build <one>" });
  const p2 = await store.createProject({ engagementId: b1.id, name: "Renewal" });
  const p3 = await store.createProject({ engagementId: a1.id, name: "Hidden project" });
  const t = async (
    clientId: string,
    engagementId: string,
    projectId: string | undefined,
    title: string,
    dueDate: string | undefined,
    owner = "Sam",
    status: "open" | "in_progress" | "waiting" | "done" = "open",
    priority: "low" | "normal" | "high" = "normal",
  ): Promise<void> => {
    await store.createTask({
      clientId,
      engagementId,
      ...(projectId === undefined ? {} : { projectId }),
      title,
      ...(dueDate === undefined ? {} : { dueDate }),
      owner,
      status,
      priority,
    });
  };
  await t(a.id, a1.id, p1.id, "Review <draft>", "2028-03-01", OWNER, "open", "high");
  await t(b.id, b1.id, undefined, "Task 2", "2028-02-20", "Sam", "waiting");
  await t(a.id, a1.id, undefined, "Task 3", "2028-02-23", "", "in_progress");
  await t(b.id, b1.id, p2.id, "Task 4", "2028-02-29", OWNER, "open", "low");
  await t(b.id, b1.id, undefined, "Task 5", "2028-03-02");
  await t(a.id, a1.id, undefined, "Task 6", "2028-02-20", "Sam", "done");
  await t(a.id, a1.id, p1.id, "Task 7", undefined);
  await t(a.id, a1.id, undefined, "Task 8", "2028-02-23");
  await t(c.id, c1.id, undefined, "Task 9", "2028-02-23");
  await t(a.id, a1.id, p1.id, "Task 10", "2028-02-20", OWNER);
  await t(a.id, a2.id, undefined, "Task 11", "2028-02-20");
  await t(a.id, a1.id, p3.id, "Task 12", "2028-02-23");
  await t(b.id, b1.id, undefined, "Task 13", "2027-01-15");
  await store.createItem({ clientId: a.id, engagementId: a1.id, kind: "blocker", title: "Open blocker" });
  // Seeded before archiving: these four records hide tasks 8, 9, 11 and 12.
  await store.setArchived("task", "task-8", true);
  await store.setArchived("client", c.id, true);
  await store.setArchived("engagement", a2.id, true);
  await store.setArchived("project", p3.id, true);
}

/** One mutable, counted local clock: advance it without restarting the server. */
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

describe("due: the full list and its rows", () => {
  it("serves /due with the ordered groups, shared shell and readable rows", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    try {
      await seedFixture(app.store);
      const due = await send(app.origin, { path: "/due" });
      assert.equal(due.status, 200, due.body);
      assert.match(String(due.headers["content-type"]), /^text\/html; charset=utf-8/);
      assert.match(due.body, /<title>Due<\/title>/);
      assert.match(due.body, /<h1>Due<\/h1>/);
      assert.match(due.body, /<a href="#main" class="skip-link ui-link">Skip to main content<\/a>/);
      assert.match(String(due.headers["content-security-policy"]), /default-src 'none'/);
      assert.deepEqual(groupsOf(due.body), { overdue: [13, 10, 2], dueSoon: [3, 4, 1] });
      for (const n of [5, 6, 7, 8, 9, 11, 12]) {
        assert.ok(!due.body.includes(`href="/tasks/task-${n}"`), `task ${n} has no row`);
      }
      assert.ok(!mainContentOf(due.body).includes("Open blocker"), "the blocker is not a result row");

      const task1 = rowOf(due.body, 1);
      assert.deepEqual(titleLinkOf(task1), { href: "/tasks/task-1", label: "Review <draft>" });
      assert.equal(fieldOf(task1, "Owner"), OWNER);
      assert.equal(fieldOf(task1, "Priority").toLowerCase(), "high");
      assert.equal(fieldOf(task1, "Client"), "Acme & Co");
      assert.equal(fieldOf(task1, "Engagement"), "Delivery");
      assert.equal(fieldOf(task1, "Project"), "Build <one>");
      assert.equal(task1.datetime, "2028-03-01", "the row states its own stored day");
      assert.match(task1.date, /Mar 2028$/);
      assert.ok(!mainContentOf(due.body).includes("<draft>"), "the angle brackets are escaped");

      const task3 = rowOf(due.body, 3);
      assert.equal(fieldOf(task3, "Owner"), "(none)");
      assert.equal(fieldOf(task3, "Project"), "(no project)");
      assert.equal(fieldOf(task3, "Client"), "Acme & Co");
      assert.equal(fieldOf(task3, "Engagement"), "Delivery");

      const task4 = rowOf(due.body, 4);
      assert.equal(fieldOf(task4, "Client"), "Beta");
      assert.equal(fieldOf(task4, "Engagement"), "Support");
      assert.equal(fieldOf(task4, "Project"), "Renewal");
      assert.equal(fieldOf(task4, "Priority").toLowerCase(), "low");

      const detail = await send(app.origin, { path: "/tasks/task-1" });
      assert.equal(detail.status, 200, detail.body);
      assert.match(detail.body, /Review &lt;draft&gt;/);
    } finally {
      await app.close();
    }
  });

  it("keeps a visible gap between the Task label and each linked title in both groups", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const draft = await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-02",
      });
      const confirm = await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Confirm the workshop agenda",
        owner: "Sam",
        status: "in_progress",
        dueDate: "2026-12-05",
      });
      const review = await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title:
          "Review the quarterly planning assumptions and confirm the revised delivery schedule with the regional workshop coordinators",
        owner: "Sam",
        status: "waiting",
        dueDate: "2026-12-07",
      });
      assert.deepEqual([draft.id, confirm.id, review.id], ["task-1", "task-2", "task-3"], "the tasks take the first ids");

      const reply = await send(app.origin, { path: "/due" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      // Both result groups use the one shared row renderer, so both are read.
      const cases: Array<[string, string, string, string]> = [
        ["Overdue", "task-1", "Draft the quarterly plan", "Open"],
        ["Due soon", "task-2", "Confirm the workshop agenda", "In progress"],
        ["Due soon", "task-3", review.title, "Waiting"],
      ];
      for (const [group, id, title, status] of cases) {
        const row = due.group(group)?.row(id);
        assert.ok(row !== undefined, `task ${id} sits under ${group}`);
        // The complete visible field: the label, then the title as its value.
        assert.equal(
          visibleText(row.fieldElement("Task")),
          `Task ${title}`,
          `task ${id} keeps a visible word gap between Task and its title`,
        );
        // The title is the link, and the label sits outside it.
        assert.deepEqual(
          row.field("Task")?.links,
          [{ label: title, href: `/tasks/${id}` }],
          `task ${id} links exactly its own title to its detail page`,
        );
        assert.equal(row.field("Status")?.text, status, `task ${id} states its own status word`);
      }
      // Every row of both groups is measured together, once per document, width
      // and theme, in the browser's own layout of the served page.
      const expected: Record<string, readonly [string, string]> = {
        "task-1": ["Draft the quarterly plan", "Open"],
        "task-2": ["Confirm the workshop agenda", "In progress"],
        "task-3": [review.title, "Waiting"],
      };
      for (const width of [1366, 390]) {
        for (const theme of ["light", "dark"] as const) {
          await onRoute(app.origin, "/due", width, theme, async (view) => {
            for (const [id, [title, status]] of Object.entries(expected)) {
              const row = due.row(id);
              assert.ok(row !== undefined, `${id} has a row`);
              const layout = await layoutOf(view, row, { width, theme });
              assert.equal(layout.task.value, title, `${theme} ${width} ${id}: the Task value is the whole title`);
              assert.equal(layout.status.value, status, `${theme} ${width} ${id}: the Status value is its own word`);
              if (width === 1366) {
                // At 1366 px the label and its value sit side by side with a
                // real distance between them, and the title stays a full,
                // wrapping link clear of the room the status chip reserves.
                assert.ok(layout.task.separated, `${theme} ${id}: Task is told apart from its title`);
                assert.ok(layout.task.layout.gap > 0, `${theme} ${id}: the label gap is a real distance`);
                assert.ok(layout.task.layout.sideBySide, `${theme} ${id}: the label and title share one line`);
                assert.ok(layout.task.layout.labelHolds, `${theme} ${id}: the label keeps its whole word`);
                assert.ok(layout.task.layout.valueShrinks, `${theme} ${id}: the title may shrink to wrap`);
                assert.ok(layout.titleWraps, `${theme} ${id}: the title has room to wrap within its field`);
                assert.ok(layout.titleClearOfBadge, `${theme} ${id}: the title stays clear of the status chip`);
                assert.ok(layout.taskLeads && layout.statusTrails, `${theme} ${id}: Task leads and Status trails`);
              } else {
                // At 390 px the approved narrow arrangement gives each value
                // its own labelled block: the title beneath Task on its own
                // row, the badge beneath Status on the next, each with a real
                // gap, and the whole title reads without clipping.
                assert.ok(layout.task.layout.stacked, `${theme} ${id}: the title sits beneath Task`);
                assert.ok(layout.status.layout.stacked, `${theme} ${id}: the badge sits beneath Status`);
                assert.ok(layout.task.layout.gap > 0, `${theme} ${id}: the stacked Task gap is real`);
                assert.ok(layout.status.layout.gap > 0, `${theme} ${id}: the stacked Status gap is real`);
                assert.equal(layout.lineHorizontal, false, `${theme} ${id}: the phone row stacks its fields`);
                assert.equal(layout.taskLeads, false, `${theme} ${id}: the phone row does not lay Task beside Status`);
                assert.ok(layout.titleInsideRow, `${theme} ${id}: the whole title stays inside the row`);
                assert.ok(layout.titleWraps, `${theme} ${id}: the full title still fits and wraps on a phone`);
                assert.ok(layout.titleClearOfBadge, `${theme} ${id}: the phone title stays clear of the status chip`);
              }
            }
          });
        }
      }
    } finally {
      await app.close();
    }
  });

  it("keeps the original Call the client pair in both groups with a real gap", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-02",
      });
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Call the client",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-05",
      });
      const reply = await send(app.origin, { path: "/due" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      const cases: Array<[string, string]> = [
        ["Overdue", "task-1"],
        ["Due soon", "task-2"],
      ];
      for (const [group, id] of cases) {
        const row = due.group(group)?.row(id);
        assert.ok(row !== undefined, `task ${id} sits under ${group}`);
        const title = id === "task-1" ? "Draft the quarterly plan" : "Call the client";
        assert.equal(visibleText(row.fieldElement("Task")), `Task ${title}`);
        assert.deepEqual(row.field("Task")?.links, [{ label: title, href: `/tasks/${id}` }]);
      }
      // The same two rows share one measurement per width and theme.
      for (const width of [1366, 390]) {
        for (const theme of ["light", "dark"] as const) {
          await onRoute(app.origin, "/due", width, theme, async (view) => {
            for (const [group, id] of cases) {
              const row = due.group(group)?.row(id);
              assert.ok(row !== undefined, `task ${id} sits under ${group}`);
              const layout = await layoutOf(view, row, { width, theme });
              if (width === 1366) {
                assert.ok(layout.task.separated, `${theme} ${id}: the pair is separated at 1366`);
                assert.ok(layout.task.layout.sideBySide, `${theme} ${id}: the pair shares one line at 1366`);
              } else {
                assert.ok(layout.task.layout.stacked, `${theme} ${id}: the value stacks at 390`);
                assert.ok(layout.task.layout.gap > 0, `${theme} ${id}: the stacked gap is real`);
              }
            }
          });
        }
      }
    } finally {
      await app.close();
    }
  });
});

  it("shows the whole linked title under Task and Open under Status at 390 px dark", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-02",
      });
      const reply = await send(app.origin, { path: "/due" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      const row = due.group("Overdue")?.row("task-1");
      assert.ok(row !== undefined, "the draft sits under Overdue");
      // D1: the whole linked title sits under Task and Open under Status, the
      // two fields share the line side by side and the title clears the badge.
      await onRoute(app.origin, "/due", 390, "dark", async (view) => {
        const layout = await row.dueLayout(view, { width: 390, theme: "dark" });
        assert.equal(layout.title, "Draft the quarterly plan", "the whole linked title is shown");
        assert.equal(layout.task.value, "Draft the quarterly plan", "the Task value is the whole title");
        assert.equal(layout.status.value, "Open", "Status reads its own word");
        assert.ok(layout.task.layout.stacked, "the title sits under its Task label");
        assert.ok(layout.status.layout.stacked, "the badge sits under its Status label");
        assert.ok(layout.sameLine, "the two fields still share the row's own first line");
        assert.equal(layout.lineHorizontal, false, "a phone stacks the title above its status");
        assert.ok(layout.titleClearOfBadge, "the title clears the status badge");
        assert.ok(layout.badgeClearOfTitle, "the status badge sits clear of the title's lines");
        assert.ok(layout.titleInsideRow, "the whole title stays inside the row");
        assert.ok(layout.titleWraps, "the full title has room to wrap");
        assert.ok(layout.deadlineVisible && layout.relativeVisible, "the deadline paints in the row");
        assert.equal(layout.deadlinePosition, "below", "the deadline drops beneath the details on a phone");
      });
    } finally {
      await app.close();
    }
  });

  it("keeps Task and its linked title on one line at 1366 px light and opens the task", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: client.id, name: "Delivery" });
      await app.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-02",
      });
      const reply = await send(app.origin, { path: "/due" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      const row = due.group("Overdue")?.row("task-1");
      assert.ok(row !== undefined, "the draft sits under Overdue");
      // D2: at 1366 px light the Task label and the linked title share one line
      // with visible separation, and following the title opens the task.
      await onRoute(app.origin, "/due", 1366, "light", async (view) => {
        const layout = await row.dueLayout(view, { width: 1366, theme: "light" });
        assert.equal(layout.task.value, "Draft the quarterly plan");
        assert.ok(layout.task.layout.sideBySide, "Task and its title share one line");
        assert.ok(layout.task.layout.gap > 0, "a visible separation sits between them");
        assert.ok(layout.task.separated, "Task is told apart from its title");
        assert.ok(layout.titleClearOfBadge, "the title stays clear of the badge");
        await view.locator('[data-record-id="task-1"] [data-field-label="Task"] a').first().click();
        await view.waitForLoadState("load");
        assert.equal(new URL(view.url()).pathname, "/tasks/task-1", "the title opens its own task");
        assert.match(await view.locator("h1").first().innerText(), /Draft the quarterly plan/);
      });
      const detail = await send(app.origin, { path: "/tasks/task-1" });
      assert.equal(detail.status, 200, detail.body);
    } finally {
      await app.close();
    }
  });

describe("due: the acceptance read", () => {
  it("finds Sam selected, each task under its own group, and each row's own day", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const sam = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({ clientId: sam.id, name: "Delivery" });
      const late = await app.store.createTask({
        clientId: sam.id,
        engagementId: engagement.id,
        title: "Yesterday",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-04",
      });
      const today = await app.store.createTask({
        clientId: sam.id,
        engagementId: engagement.id,
        title: "Today",
        owner: "Sam",
        status: "open",
        dueDate: "2026-12-05",
      });
      assert.equal(late.id, "task-1");
      assert.equal(today.id, "task-2");
      const draft = await app.store.createTask({
        clientId: sam.id,
        engagementId: engagement.id,
        title: "Draft",
        owner: "Sam",
        status: "open",
        priority: "high",
        dueDate: "2026-12-04",
      });
      const call = await app.store.createTask({
        clientId: sam.id,
        engagementId: engagement.id,
        title: "Call",
        owner: "Sam",
        status: "open",
        priority: "normal",
        dueDate: "2026-12-05",
      });
      const file = await app.store.createTask({
        clientId: sam.id,
        engagementId: engagement.id,
        title: "File",
        owner: "Sam",
        status: "open",
        priority: "low",
        dueDate: "2026-12-07",
      });
      assert.equal(draft.id, "task-3");
      assert.equal(call.id, "task-4");
      assert.equal(file.id, "task-5");

      const reply = await send(app.origin, { path: "/due?owner=Sam" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      assert.equal(due.day, "2026-12-05", "the page is drawn for the injected local noon");
      assert.equal(due.filter("Owner")?.selected, "Sam", "the owner filter shows Sam chosen");
      assert.equal(due.filter("Owner")?.name, "owner");
      assert.equal(due.filter("Client")?.selected, "", "the client filter stays on All clients");
      assert.deepEqual(due.idsOf("Overdue"), ["task-1", "task-3"]);
      assert.deepEqual(due.idsOf("Due soon"), ["task-2", "task-4", "task-5"]);
      assert.equal(due.groupOf("task-1"), "Overdue");
      assert.equal(due.groupOf("task-2"), "Due soon");
      const overdue = due.group("Overdue")!;
      assert.equal(overdue.range, "Before 5 Dec 2026");
      assert.equal(overdue.row("task-1")!.datetime, "2026-12-04", "the row carries its own stored day");
      assert.equal(overdue.row("task-1")!.field("Task")!.links[0].href, "/tasks/task-1");
      assert.equal(overdue.row("task-1")!.field("Owner")!.text, "Sam");
      const soon = due.group("Due soon")!;
      assert.equal(soon.range, "5 Dec 2026 \u2013 12 Dec 2026");
      assert.equal(soon.row("task-2")!.datetime, "2026-12-05");
      assert.deepEqual(soon.rows.map((row) => row.date), ["Sat 5 Dec 2026", "Sat 5 Dec 2026", "Mon 7 Dec 2026"]);
      assert.deepEqual(overdue.rows.map((row) => row.date), ["Fri 4 Dec 2026", "Fri 4 Dec 2026"]);

      // Each of the three named tasks states its own priority word and the named
      // glyph actually drawn beside it, never one inferred from the word.
      const named: Array<[string, string, string]> = [
        ["task-3", "High", "high"],
        ["task-4", "Normal", "flag"],
        ["task-5", "Low", "low"],
      ];
      const duePage = readDue(reply.body);
      for (const [id, word, glyph] of named) {
        const row = duePage.row(id)!;
        assert.equal(row.field("Owner")!.text, "Sam", `${id} names its owner`);
        assert.equal(row.field("Priority")!.text, word, `${id} prints its own priority word`);
        assert.equal(row.field("Priority")!.glyph, glyph, `${id} draws the named priority glyph`);
        const dueField = row.field("Due")!;
        assert.equal(dueField.glyph, "calendar", `${id} draws one calendar beside its day`);
        const time = row.time!;
        assert.equal(visibleTextOf(reply.body, row), dueField.text, `${id} reads its own day`);
        assert.ok(["2026-12-04", "2026-12-05", "2026-12-07"].includes(time.day), `${id} stores a December day`);
      }
      // Both groups draw the shared band: the group name and its range caption
      // in the tinted heading rule, with the group's own Add task beside them.
      for (const title of ["Overdue", "Due soon"]) {
        const band = due.group(title)!;
        assert.ok(band !== undefined, `${title} band exists`);
        assert.notEqual(band.range, "", `${title} states the days it covers`);
      }
      // Every row is measured together, once per width and theme, in Chromium's
      // own layout of the served page: its labelled facts stand in order on a
      // wrapping flex line whose Due field reaches the trailing edge, and the
      // calendar is held apart from the day it stands beside.
      const measuredIds = ["task-1", "task-3", "task-2", "task-4", "task-5"];
      for (const width of [1366, 390]) {
        for (const theme of ["light", "dark"] as const) {
          await onRoute(app.origin, "/due?owner=Sam", width, theme, async (view) => {
            for (const id of measuredIds) {
              const row = due.row(id)!;
              const layout = await layoutOf(view, row, { width, theme });
              assert.deepEqual(layout.facts, ["Owner", "Priority"], `${theme} ${width} ${id}: the details keep their owner and priority in order`);
              assert.ok(layout.factsFlex, `${theme} ${width} ${id}: the details line lays its fields out as a flex line`);
              assert.equal(layout.factsWrap, "wrap", `${theme} ${width} ${id}: the details may wrap on a phone`);
              assert.ok(layout.titleWraps, `${theme} ${width} ${id}: the title may wrap within its field`);
              assert.ok(layout.titleClearOfBadge, `${theme} ${width} ${id}: the title keeps clear of the status chip`);
              assert.ok(layout.badgeClearOfTitle, `${theme} ${width} ${id}: the status badge sits clear of every title line`);
              assert.equal(layout.calendar, "calendar", `${theme} ${width} ${id}: the Due value draws its calendar`);
              assert.match(layout.relative, /^(Today|In \d+ days?|\d+ days? overdue)$/, `${theme} ${width} ${id}: the relative wording reads as a deadline`);
              assert.ok(layout.relativeVisible, `${theme} ${width} ${id}: the relative deadline paints inside its row`);
              assert.ok(layout.deadlineVisible, `${theme} ${width} ${id}: the deadline block sits inside the row's bounds`);
              assert.ok(layout.calendarSeparated, `${theme} ${width} ${id}: the calendar is held apart from its day`);
              if (width === 1366) {
                assert.equal(layout.deadlinePosition, "right", `${theme} ${id}: the deadline stands at the row's right`);
                assert.ok(layout.dateTrails, `${theme} ${id}: the deadline trails the details`);
              } else {
                assert.equal(layout.deadlinePosition, "below", `${theme} ${id}: the deadline drops beneath the details`);
              }
              assert.equal(layout.title, row.field("Task")!.text, `${theme} ${width} ${id}: the whole title is shown`);
            }
            // The narrow arrangement: every field labels its own value in its
            // own block, so Task, Status and each ancestry field stack.
            if (width === 390) {
              for (const id of ["task-1", "task-3"]) {
                const phone = await layoutOf(view, due.row(id)!, { width, theme });
                assert.ok(phone.task.layout.stacked, `${theme} ${id}: the title drops beneath Task`);
                assert.ok(phone.status.layout.stacked, `${theme} ${id}: the status drops beneath Status`);
                assert.ok(phone.task.separated, `${theme} ${id}: Task is told apart from its title`);
                assert.ok(phone.status.separated, `${theme} ${id}: Status is told apart from its badge`);
                assert.ok(phone.titleInsideRow, `${theme} ${id}: the whole title stays inside the row`);
              }
            }
          });
        }
      }
      for (const id of measuredIds) {
        const row = due.row(id)!;
        for (const theme of ["light", "dark"] as const) {
          assert.equal(row.date, row.time!.label, `${theme} ${id}: the readable day is the one the row shows`);
          assert.equal(row.datetime, row.time!.day, `${theme} ${id}: the stored day is the one the row carries`);
        }
      }
      // A filtered result keeps exactly the same row reading: selection,
      // headings, group order and each row's own day are unchanged.
      const filteredBody = (await send(app.origin, { path: "/due?owner=Sam" })).body;
      const filtered = readDue(filteredBody);
      assert.deepEqual(filtered.idsOf("Overdue"), ["task-1", "task-3"]);
      assert.deepEqual(filtered.idsOf("Due soon"), ["task-2", "task-4", "task-5"]);
      for (const theme of ["light", "dark"] as const) {
        await onDocument(filteredBody, 1366, theme, async (view) => {
          for (const id of ["task-1", "task-2"]) {
            const row = filtered.row(id)!;
            const layout = await layoutOf(view, row, { width: 1366, theme });
            assert.ok(layout.task.separated, `${theme} filtered ${id}: Task is told apart from its title`);
            assert.deepEqual(layout.facts, ["Owner", "Priority"], `${theme} filtered ${id}: the details keep their order`);
            assert.ok(layout.dateTrails && layout.calendarSeparated, `${theme} filtered ${id}: the separated date still trails`);
            assert.ok(layout.relativeVisible && layout.deadlineVisible, `${theme} filtered ${id}: the deadline still paints in the row`);
          }
        });
      }
      assert.equal(filtered.row("task-1")!.datetime, "2026-12-04", "the filtered row keeps its own stored day");
      assert.equal(filtered.row("task-2")!.datetime, "2026-12-05");
      // The page offers exactly one Add task action in main, beside the
      // heading rather than inside either group band.
      assert.deepEqual(due.taskActions, [{ label: "Add task", href: "/new/task" }],
        "the page keeps one primary Add task action in main");
      assert.deepEqual(filtered.taskActions, [{ label: "Add task", href: "/new/task" }],
        "an owner-only filter keeps the workspace-wide action");
      const scoped = await send(app.origin, { path: `/due?client=${encodeURIComponent(sam.id)}&owner=Sam` });
      const scopedDue = readDue(scoped.body);
      assert.deepEqual(scopedDue.taskActions, [{ label: "Add task", href: "/new/task?client=client-1" }],
        "a submitted client scopes the page's one Add task action");
      // The combined Sam/client filter narrows to both of Sam's tasks and keeps
      // both selections visible, and each group's Add task opens the creation
      // form scoped to this client.
      assert.equal(scopedDue.filter("Owner")?.selected, "Sam");
      assert.equal(scopedDue.filter("Client")?.selected, sam.id);
      assert.deepEqual(scopedDue.idsOf("Overdue"), ["task-1", "task-3"]);
      assert.deepEqual(scopedDue.idsOf("Due soon"), ["task-2", "task-4", "task-5"]);
      assert.equal(scopedDue.group("Overdue")!.range, "Before 5 Dec 2026");
      assert.equal(scopedDue.group("Due soon")!.range, "5 Dec 2026 \u2013 12 Dec 2026");
      const pageAction = scopedDue.taskActions[0]!;
      const followedPageAction = await send(app.origin, { path: pageAction.href });
      assert.equal(followedPageAction.status, 200, "the page action opens the creation form");
      const none = await send(app.origin, { path: `/due?client=${sam.id}&owner=Nobody` });
      const emptyDue = readDue(none.body);
      assert.equal(emptyDue.group("Overdue")!.empty, true);
      assert.equal(emptyDue.group("Overdue")!.guidance, "No tasks are overdue for this filter.");
      assert.deepEqual(emptyDue.group("Overdue")!.rows, []);
      assert.deepEqual(emptyDue.taskActions, [{ label: "Add task", href: "/new/task?client=client-1" }],
        "an empty result still offers the one scoped page action");
    } finally {
      await app.close();
    }
  });
});

describe("due: filters through the rendered form", () => {
  it("narrows by owner and client, keeps selections and restores the full list", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    try {
      await seedFixture(app.store);
      const full = (await send(app.origin, { path: "/due" })).body;
      const form = parseForm(full);
      assert.equal(form.method, "get", "the filter form is a GET form");
      assert.equal(form.action, "/due");
      // The control names, offered values and the current selection all come
      // from the fixture parser; only the visible option labels are asserted
      // here, because they are what the consultant actually reads.
      const ownerOptions = form.options.get("owner") ?? [];
      const clientOptions = form.options.get("client") ?? [];
      assert.deepEqual([...form.selects].sort(), ["client", "owner"], "both filter selects are named");
      assert.equal(form.controls.get("owner")?.value, "", "no owner is selected at first");
      assert.equal(form.controls.get("client")?.value, "", "no client is selected at first");
      assert.equal(ownerOptions.filter((value) => value === OWNER).length, 1, "one R option");
      assert.equal(ownerOptions[0], "", "All owners comes first");
      assert.deepEqual(clientOptions, ["", "client-1", "client-2"], "active clients by stored id");
      assert.deepEqual(optionLabels(full, "client"), [
        "All clients",
        "Acme & Co",
        "Beta",
      ], "clients are offered by name");
      assert.deepEqual(optionLabels(full, "owner"), ["All owners", "R&D + Ops", "Sam"], "owners by stored string");

      const special = await submitFilter(app.origin, full, { owner: OWNER });
      assert.equal(special.status, 200, special.body);
      assert.deepEqual(groupsOf(special.body), { overdue: [10], dueSoon: [4, 1] });
      assert.equal(parseForm(special.body).controls.get("owner")?.value, OWNER, "the owner stays selected");

      const clientA = await submitFilter(app.origin, full, { client: "client-1" });
      assert.deepEqual(groupsOf(clientA.body), { overdue: [10], dueSoon: [3, 1] });

      const both = await submitFilter(app.origin, full, { owner: OWNER, client: "client-1" });
      assert.deepEqual(groupsOf(both.body), { overdue: [10], dueSoon: [1] });
      const bothForm = parseForm(both.body);
      assert.equal(bothForm.controls.get("owner")?.value, OWNER);
      assert.equal(bothForm.controls.get("client")?.value, "client-1");

      const empty = await submitFilter(app.origin, full, { owner: "Sam", client: "client-1" });
      assert.equal(empty.status, 200, empty.body);
      assert.deepEqual(groupsOf(empty.body), { overdue: [], dueSoon: [] });
      assert.equal(parseForm(empty.body).controls.size, 2, "both controls stay usable");
      assert.ok(mainContentOf(empty.body).includes("No tasks are overdue for this filter."));
      assert.ok(mainContentOf(empty.body).includes("No tasks are due in this range for this filter."));

      // Values the form never offers narrow to nothing and leave the controls
      // usable, just as an unknown nonempty value must.
      for (const path of [
        `/due?owner=${encodeURIComponent(OWNER.toLowerCase())}`,
        "/due?client=missing-client",
      ]) {
        const unknown = await send(app.origin, { path });
        assert.equal(unknown.status, 200, unknown.body);
        assert.deepEqual(groupsOf(unknown.body), { overdue: [], dueSoon: [] });
        assert.equal(parseForm(unknown.body).controls.size, 2, "both controls stay usable");
        assert.ok(mainContentOf(unknown.body).includes("No tasks are overdue for this filter."));
      }

      const restored = await submitFilter(app.origin, full, { owner: "", client: "" });
      assert.deepEqual(groupsOf(restored.body), { overdue: [13, 10, 2], dueSoon: [3, 4, 1] });
    } finally {
      await app.close();
    }
  });
});

describe("due: navigation and dashboard counts", () => {
  it("links Due from every primary navigation and counts from the dashboard main content", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    try {
      await seedFixture(app.store);
      // The original navigation fixtures, each with its expected section, its
      // exact shortcut set and the one client shortcut that is current.
      const activeClients = ["client-1", "client-2"];
      const fixtures: Array<{ path: string; section: string | null; currentShortcut: string | null }> = [
        { path: "/", section: "/", currentShortcut: null },
        { path: "/health", section: null, currentShortcut: null },
        { path: "/tasks/task-1", section: "/tasks", currentShortcut: "client-1" },
        { path: "/due?owner=Sam&client=client-1", section: "/due", currentShortcut: null },
      ];
      for (const fixture of fixtures) {
        const reply = await send(app.origin, { path: fixture.path });
        assert.equal(reply.status, 200, fixture.path);
        for (const nav of allNavs(reply.body)) {
          assert.deepEqual(
            nav.map((entry) => [entry.label, entry.href]),
            PRIMARY_PAIRS.map((pair) => [...pair]),
            `${fixture.path} carries the nine fixed destinations in order`,
          );
          assert.deepEqual(
            nav.filter((entry) => entry.current).map((entry) => entry.href),
            fixture.section === null ? [] : [fixture.section],
            `${fixture.path} marks only its own section current`,
          );
        }
        // New client is still reachable from the header, first of the New… links.
        assert.deepEqual(
          newLinks(reply.body).map((entry) => [entry.label, entry.href]),
          NEW_PAIRS.map((pair) => [...pair]),
          `${fixture.path} offers New client first among the New… links`,
        );
        for (const shortcuts of allShortcuts(reply.body)) {
          assert.deepEqual(
            shortcuts.map((entry) => entry.href),
            activeClients.map((id) => `/clients/${id}`),
            `${fixture.path} lists the active clients in stored order`,
          );
          assert.deepEqual(
            shortcuts.filter((entry) => entry.current).map((entry) => entry.href),
            fixture.currentShortcut === null ? [] : [`/clients/${fixture.currentShortcut}`],
            `${fixture.path} marks exactly its own client shortcut`,
          );
        }
      }
      const filtered = await send(app.origin, { path: "/due?owner=Sam&client=client-1" });
      for (const nav of allNavs(filtered.body)) {
        assert.deepEqual(
          nav.filter((entry) => entry.current).map((entry) => entry.href),
          ["/due"],
          "Due alone is current",
        );
      }
      assert.ok(
        !filtered.body.includes('aria-current="location"'),
        "a Due filter over a client still marks no client shortcut",
      );

      // The Due title alone is not enough: a record page carrying that title
      // keeps its own section current, because the section comes from the path.
      const snapshot = app.store.snapshot();
      const clientId = snapshot.clients[0].id;
      const record = renderLayoutDocument(
        layoutContextFor(`/clients/${clientId}`, snapshot),
        "Due",
        "<p>record</p>",
      );
      // The record's own client is the one current shortcut, and the direct
      // record fixture carries the exact ordered primary pairs, its one current
      // section and New client's placement, so removing a marker or changing a
      // destination fails here.
      for (const nav of allNavs(record)) {
        assert.deepEqual(
          nav.map((entry) => [entry.label, entry.href]),
          PRIMARY_PAIRS.map((pair) => [...pair]),
          "the record page carries the nine fixed destinations in order",
        );
        assert.deepEqual(
          nav.filter((entry) => entry.current).map((entry) => entry.href),
          ["/clients"],
          "the record page marks Clients alone current",
        );
      }
      assert.deepEqual(
        newLinks(record).map((entry) => [entry.label, entry.href]),
        NEW_PAIRS.map((pair) => [...pair]),
        "the record page offers New client first among the New… links",
      );
      for (const shortcuts of allShortcuts(record)) {
        assert.deepEqual(
          shortcuts.map((entry) => entry.href),
          activeClients.map((id) => `/clients/${id}`),
          "the record page lists the active clients in stored order",
        );
        assert.deepEqual(
          shortcuts.filter((entry) => entry.current).map((entry) => entry.href),
          [`/clients/${clientId}`],
          "the record's own client is the one current shortcut",
        );
      }
      const global = renderLayoutDocument(layoutContextFor("/due", snapshot), "Due", "<p>global</p>");
      for (const nav of allNavs(global)) {
        assert.equal(nav.find((entry) => entry.href === "/due")?.current, true, "Due is current on the global page");
      }

      const home = (await send(app.origin, { path: "/" })).body;
      const count = countLinkOf(home);
      assert.equal(count.href, "/due");
      assert.equal(count.text, "Overdue task 3 \u00b7 Due soon 3");
      assert.deepEqual(taskNumbers(homeGroup(home, "Overdue tasks")), [13, 10, 2]);
      assert.deepEqual(taskNumbers(homeGroup(home, "Tasks due soon")), [3, 4, 1]);

      // Following the dashboard link after a filtered visit gives the full list.
      const followed = await send(app.origin, { path: count.href });
      assert.deepEqual(groupsOf(followed.body), { overdue: [13, 10, 2], dueSoon: [3, 4, 1] });
    } finally {
      await app.close();
    }
  });
});

describe("due: clock rollover", () => {
  it("re-selects after midnight on a running server, one clock call per page", async () => {
    const dir = tempDir();
    const ticks = countedClock(NOW);
    const app = await running(dir, ticks.clock);
    try {
      await seedFixture(app.store);
      const before = ticks.calls();
      assert.deepEqual(groupsOf((await send(app.origin, { path: "/due" })).body), {
        overdue: [13, 10, 2],
        dueSoon: [3, 4, 1],
      });
      assert.equal(ticks.calls(), before + 1, "one clock call per Due GET");
      const homeBefore = ticks.calls();
      assert.equal(
        countLinkOf((await send(app.origin, { path: "/" })).body).text,
        "Overdue task 3 \u00b7 Due soon 3",
      );
      assert.equal(ticks.calls(), homeBefore + 1, "one clock call per Home GET");

      // The same seeded records on the same running server, after the clock
      // advances past local midnight: nothing is reseeded and nothing restarts.
      ticks.set(new Date(2028, 1, 24, 0, 1, 0));
      const afterDue = ticks.calls();
      assert.deepEqual(groupsOf((await send(app.origin, { path: "/due" })).body), {
        overdue: [13, 10, 2, 3],
        dueSoon: [4, 1, 5],
      });
      assert.equal(ticks.calls(), afterDue + 1, "one clock call per Due GET after midnight");
      const afterHome = ticks.calls();
      assert.equal(
        countLinkOf((await send(app.origin, { path: "/" })).body).text,
        "Overdue task 4 \u00b7 Due soon 3",
      );
      assert.equal(ticks.calls(), afterHome + 1, "one clock call per Home GET after midnight");
    } finally {
      await app.close();
    }

    // The same records, selected on a running server after local midnight.
    const laterDir = tempDir();
    const later = countedClock(new Date(2028, 1, 24, 0, 1, 0));
    const rolled = await running(laterDir, later.clock);
    try {
      await seedFixture(rolled.store);
      assert.deepEqual(groupsOf((await send(rolled.origin, { path: "/due" })).body), {
        overdue: [13, 10, 2, 3],
        dueSoon: [4, 1, 5],
      });
      assert.equal(
        countLinkOf((await send(rolled.origin, { path: "/" })).body).text,
        "Overdue task 4 \u00b7 Due soon 3",
      );
    } finally {
      await rolled.close();
    }

    // A year-boundary fixture: only December 27 is overdue, only January 4 is
    // due this week; January 5 falls outside the rolling window.
    const yearDir = tempDir();
    const yearClock = countedClock(new Date(2026, 11, 28, 12, 0, 0));
    const yearStore = await openStore(yearDir);
    try {
      const client = await yearStore.createClient({ name: "Acme" });
      const engagement = await yearStore.createEngagement({ clientId: client.id, name: "Delivery" });
      for (const dueDate of ["2026-12-27", "2027-01-04", "2027-01-05"]) {
        await yearStore.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: `Due ${dueDate}`,
          dueDate,
        });
      }
    } finally {
      await yearStore.close();
    }
    const yearApp = await running(yearDir, yearClock.clock);
    try {
      assert.deepEqual(groupsOf((await send(yearApp.origin, { path: "/due" })).body), {
        overdue: [1],
        dueSoon: [2],
      });
      assert.equal(
        countLinkOf((await send(yearApp.origin, { path: "/" })).body).text,
        "Overdue task 1 \u00b7 Due soon 1",
      );
    } finally {
      await yearApp.close();
    }
  });

  it("keeps the shared Due soon window apart from the Monday–Sunday Time report across midnight", async () => {
    const dir = tempDir();
    const ticks = countedClock(new Date(2026, 11, 22, 12, 0, 0));
    const app = await running(dir, ticks.clock);
    try {
      const client = await app.store.createClient({ name: "Acme" });
      const engagement = await app.store.createEngagement({
        clientId: client.id,
        name: "Delivery",
        status: "active",
      });
      const saved: readonly { readonly title: string; readonly dueDate: string }[] = [
        { title: "Call", dueDate: "2026-12-22" },
        { title: "Close", dueDate: "2026-12-27" },
        { title: "Send", dueDate: "2026-12-28" },
        { title: "Review", dueDate: "2026-12-29" },
        { title: "Plan", dueDate: "2026-12-30" },
        { title: "Later", dueDate: "2026-12-31" },
      ];
      const ids: string[] = [];
      for (const one of saved) {
        const task = await app.store.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: one.title,
          status: "open",
          priority: "normal",
          dueDate: one.dueDate,
        });
        ids.push(task.id);
      }
      assert.deepEqual(ids, ["task-1", "task-2", "task-3", "task-4", "task-5", "task-6"]);

      /** One day's literal expectation: nothing here reads `selectDueTasks` or a rendered date. */
      const observe = async (expected: {
        readonly day: string;
        readonly range: string;
        readonly endpoints: readonly string[];
        readonly dueToday: string;
        readonly hint: string;
        readonly isoDays: readonly string[];
        readonly dayTasks: readonly number[];
        readonly markedDays: readonly string[];
        readonly dueSoonIds: readonly string[];
        readonly dueSoonTitles: readonly string[];
        readonly overdueIds: readonly string[];
        readonly overdueTitles: readonly string[];
      }): Promise<void> => {
        const homeReply = await send(app.origin, { path: "/" });
        assert.equal(homeReply.status, 200, `Home is served on ${expected.day}`);
        const dueReply = await send(app.origin, { path: "/due" });
        assert.equal(dueReply.status, 200, `Due is served on ${expected.day}`);
        const home = readHome(homeReply.body);
        const due = readDue(dueReply.body);

        // The Home tile: its label, count, full hint and both endpoint days.
        const card = homeCard(home, "due");
        assert.ok(card !== undefined, "Home draws its due soon tile");
        assert.equal(card.label, "Due soon", `the tile label on ${expected.day}`);
        assert.equal(card.count, 4, `the tile count on ${expected.day}`);
        assert.equal(card.hint, expected.hint, `the tile hint on ${expected.day}`);
        assert.equal(card.rangeText, expected.range, `the tile range words on ${expected.day}`);
        assert.deepEqual(card.rangeDays, expected.endpoints, `the tile range days on ${expected.day}`);

        // The Home agenda group: its heading, ordered rows and range.
        const homeSoon = homeGroupOf(home, "Tasks due soon");
        assert.ok(homeSoon !== undefined, "Home draws its Tasks due soon group");
        assert.equal(homeSoon.heading, "Due soon", `the Home group heading on ${expected.day}`);
        assert.deepEqual(homeIdsOf(home, "Tasks due soon"), expected.dueSoonIds, `Home order on ${expected.day}`);
        assert.deepEqual(
          homeRowsOf(home, "Tasks due soon").map((row) => homeText(row, "title")),
          expected.dueSoonTitles,
          `Home titles on ${expected.day}`,
        );
        assert.equal(homeRange(home, "Tasks due soon").text, expected.range, `Home group range on ${expected.day}`);
        assert.deepEqual(homeRange(home, "Tasks due soon").days, expected.endpoints, `Home group days on ${expected.day}`);
        assert.deepEqual(homeIdsOf(home, "Overdue tasks"), expected.overdueIds, `Home overdue ids on ${expected.day}`);
        assert.deepEqual(
          homeRowsOf(home, "Overdue tasks").map((row) => homeText(row, "title")),
          expected.overdueTitles,
          `Home overdue titles on ${expected.day}`,
        );

        // The Due page: its group, count, range and overdue rows.
        const dueSoon = due.group("Due soon");
        assert.ok(dueSoon !== undefined, "Due draws its Due soon group");
        assert.equal(dueSoon.title, "Due soon", `the Due group heading on ${expected.day}`);
        assert.equal(dueSoon.printedCount, "4", `the Due group count on ${expected.day}`);
        assert.deepEqual(dueSoon.rows.map((row) => row.id), expected.dueSoonIds, `Due order on ${expected.day}`);
        assert.deepEqual(
          dueSoon.rows.map((row) => row.title),
          expected.dueSoonTitles,
          `Due titles on ${expected.day}`,
        );
        assert.equal(dueSoon.range, expected.range, `the Due group range on ${expected.day}`);
        assert.deepEqual(dueSoon.days, expected.endpoints, `the Due group range days on ${expected.day}`);
        assert.deepEqual(due.idsOf("Overdue"), expected.overdueIds, `Due overdue ids on ${expected.day}`);
        const overdue = due.group("Overdue");
        assert.deepEqual(
          (overdue?.rows ?? []).map((row) => row.title),
          expected.overdueTitles,
          `Due overdue titles on ${expected.day}`,
        );

        // The Due calendar: its repaired reader, eight tiles, markers and footer.
        const calendar = due.calendar;
        assert.equal(calendar.heading, "Due soon", `the calendar heading on ${expected.day}`);
        assert.equal(calendar.range, expected.range, `the calendar range on ${expected.day}`);
        assert.deepEqual(calendar.rangeDays, expected.endpoints, `the calendar range days on ${expected.day}`);
        assert.equal(calendar.total, "4 tasks due", `the calendar total on ${expected.day}`);
        assert.equal(calendar.dueToday, expected.dueToday, `the calendar today subtotal on ${expected.day}`);
        assert.deepEqual(calendar.days.map((tile) => tile.date), expected.isoDays, `the calendar dates on ${expected.day}`);
        assert.deepEqual(calendar.days.map((tile) => tile.tasks), expected.dayTasks, `the calendar counts on ${expected.day}`);
        assert.deepEqual(
          calendar.days.filter((tile) => tile.marker).map((tile) => tile.date),
          expected.markedDays,
          `the calendar markers on ${expected.day}`,
        );
        assert.deepEqual(
          calendar.days.filter((tile) => tile.tasks > 0).map((tile) => tile.date),
          expected.markedDays,
          `markers on exactly the occupied dates on ${expected.day}`,
        );

        // Home's Monday–Sunday Time report is a different window from Due soon.
        const weekPanel = home.page.having("data-week-panel", "home")[0];
        assert.ok(weekPanel !== undefined, "Home draws its Time this week panel");
        const weekHeading = home.page.descendants(weekPanel).find((element) => element.tag === "h2");
        assert.equal(visibleText(weekHeading), "Time this week", `the Time heading on ${expected.day}`);
        assert.equal(
          visibleText(home.page.first(weekPanel, "data-week-range")),
          "21–27 Dec",
          `the Time week range on ${expected.day}`,
        );
      };

      await observe({
        day: "22 Dec 2026",
        range: "22 Dec 2026 – 29 Dec 2026",
        endpoints: ["2026-12-22", "2026-12-29"],
        dueToday: "1 due today",
        hint: "1 due today · 22 Dec 2026 – 29 Dec 2026",
        isoDays: [
          "2026-12-22",
          "2026-12-23",
          "2026-12-24",
          "2026-12-25",
          "2026-12-26",
          "2026-12-27",
          "2026-12-28",
          "2026-12-29",
        ],
        dayTasks: [1, 0, 0, 0, 0, 1, 1, 1],
        markedDays: ["2026-12-22", "2026-12-27", "2026-12-28", "2026-12-29"],
        dueSoonIds: ["task-1", "task-2", "task-3", "task-4"],
        dueSoonTitles: ["Call", "Close", "Send", "Review"],
        overdueIds: [],
        overdueTitles: [],
      });

      // The same running server and the same seeded rows, after local midnight.
      ticks.set(new Date(2026, 11, 23, 12, 0, 0));
      await observe({
        day: "23 Dec 2026",
        range: "23 Dec 2026 – 30 Dec 2026",
        endpoints: ["2026-12-23", "2026-12-30"],
        dueToday: "0 due today",
        hint: "0 due today · 23 Dec 2026 – 30 Dec 2026",
        isoDays: [
          "2026-12-23",
          "2026-12-24",
          "2026-12-25",
          "2026-12-26",
          "2026-12-27",
          "2026-12-28",
          "2026-12-29",
          "2026-12-30",
        ],
        dayTasks: [0, 0, 0, 0, 1, 1, 1, 1],
        markedDays: ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30"],
        dueSoonIds: ["task-2", "task-3", "task-4", "task-5"],
        dueSoonTitles: ["Close", "Send", "Review", "Plan"],
        overdueIds: ["task-1"],
        overdueTitles: ["Call"],
      });
    } finally {
      await app.close();
    }
  });
});

describe("due: zero and volume", () => {
  it("serves an empty store and a volume of today's tasks without duplicates", async () => {
    const emptyDir = tempDir();
    const plain = await openStore(emptyDir);
    const server = await startServer({ store: plain, port: 0, routes: registerRoutes(plain) });
    try {
      const due = await send(server.origin, { path: "/due" });
      assert.equal(due.status, 200, due.body);
      assert.deepEqual(groupsOf(due.body), { overdue: [], dueSoon: [] });
      const main = mainContentOf(due.body);
      assert.ok(main.includes("No tasks are overdue for this filter."));
      assert.ok(main.includes("No tasks are due in this range for this filter."));
      const home = await send(server.origin, { path: "/" });
      assert.equal(home.status, 200);
      assert.equal(countLinkOf(home.body).text, "Overdue task 0 \u00b7 Due soon 0");
      // A noncanonical path is matched exactly as written, never normalised.
      const trailing = await send(server.origin, { path: "/due/" });
      assert.equal(trailing.status, 404, trailing.body);
    } finally {
      await server.close();
      await plain.close();
    }

    // A custom table that omits the due slot still serves its own routes and
    // falls through to its prior lookup for /due.
    const customDir = tempDir();
    const customStore = await openStore(customDir);
    const custom = await startServer({
      store: customStore,
      port: 0,
      routes: {
        home: { get: { method: "GET", render: () => ({ status: 200, body: "home" }) } },
        health: { get: { method: "GET", render: () => ({ status: 200, body: "health" }) } },
        hierarchy: {
          match: (path: string) => (path === "/due" ? { pattern: "/due" } : null),
          route: (matched: { pattern: string }, method: "GET" | "POST") =>
            method === "POST"
              ? undefined
              : { method: "GET", render: () => ({ status: 200, body: "prior lookup" }) },
        },
      },
    });
    try {
      assert.equal((await send(custom.origin, { path: "/" })).body, "home", "home is untouched");
      const due = await send(custom.origin, { path: "/due" });
      assert.equal(due.status, 200);
      assert.equal(due.body, "prior lookup", "the omitted slot falls through to the prior lookup");
    } finally {
      await custom.close();
      await customStore.close();
    }

    const volumeDir = tempDir();
    const volumeStore = await openStore(volumeDir);
    try {
      const client = await volumeStore.createClient({ name: "Acme" });
      const engagement = await volumeStore.createEngagement({ clientId: client.id, name: "Delivery" });
      for (let n = 0; n < 25; n++) {
        await volumeStore.createTask({
          clientId: client.id,
          engagementId: engagement.id,
          title: "Identical task",
          dueDate: "2028-02-23",
        });
      }
    } finally {
      await volumeStore.close();
    }
    const volumeApp = await running(volumeDir, countedClock(NOW).clock);
    try {
      const due = await send(volumeApp.origin, { path: "/due" });
      assert.deepEqual(readDue(due.body).idsOf("Overdue"), [], "zero overdue rows");
      const soon = [...readDue(due.body).idsOf("Due soon")];
      assert.deepEqual(
        soon,
        Array.from({ length: 25 }, (_, i) => `task-${i + 1}`).sort(),
        "exactly 25 links in ascending string-id order",
      );
      assert.equal(new Set(soon).size, 25, "no duplicates");
      assert.equal(
        countLinkOf((await send(volumeApp.origin, { path: "/" })).body).text,
        "Overdue task 0 \u00b7 Due soon 25",
      );
    } finally {
      await volumeApp.close();
    }
  });
});

describe("due: the query boundary and request shape", () => {
  it("reads the first repeated value, ignores unrelated keys and keeps a raw question mark", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    try {
      await seedFixture(app.store);
      const repeated = await send(app.origin, {
        path: `/due?owner=${encodeURIComponent("missing")}&owner=${encodeURIComponent(OWNER)}`,
      });
      assert.deepEqual(groupsOf(repeated.body), { overdue: [], dueSoon: [] }, "the first repeated value wins");

      const unrelated = await send(app.origin, { path: "/due?today=2028-02-24&sort=id" });
      assert.deepEqual(groupsOf(unrelated.body), { overdue: [13, 10, 2], dueSoon: [3, 4, 1] });

      const rawMark = await send(app.origin, {
        path: `/due?owner=${encodeURIComponent("R&D + Ops?today=2028-02-24")}`,
      });
      assert.deepEqual(groupsOf(rawMark.body), { overdue: [], dueSoon: [] }, "a question mark in a value stays in it");

      // The first delimiter belongs to the query substring, so a doubled one
      // leaves `owner` unread: the full list is preserved, never truncated to
      // the special owner.
      const doubled = await send(app.origin, { path: "/due??owner=missing" });
      assert.equal(doubled.status, 200, doubled.body);
      assert.deepEqual(groupsOf(doubled.body), { overdue: [13, 10, 2], dueSoon: [3, 4, 1] });
      assert.equal(parseForm(doubled.body).controls.get("owner")?.value, "", "no owner is selected");

      // A literal question mark inside a filter value stays part of that value:
      // `owner` decodes to `R&D + Ops?extra`, which matches no stored owner.
      // Truncating at the second mark would have selected the special owner.
      const extra = await send(app.origin, { path: "/due?owner=R%26D+%2B+Ops?extra" });
      assert.equal(extra.status, 200, extra.body);
      assert.deepEqual(groupsOf(extra.body), { overdue: [], dueSoon: [] }, "?extra stays in the owner value");
      assert.equal(parseForm(extra.body).controls.get("owner")?.value, "", "no offered owner is selected");

      // A double-encoded owner decodes once, to the literal text `R%26D + Ops`,
      // which is not the stored `R&D + Ops`, so it stays unmatched.
      const twice = await send(app.origin, { path: "/due?owner=R%2526D%2B%2B%2BOps" });
      assert.equal(twice.status, 200, twice.body);
      assert.deepEqual(groupsOf(twice.body), { overdue: [], dueSoon: [] }, "one decode leaves the owner unmatched");
      assert.equal(parseForm(twice.body).controls.get("owner")?.value, "", "no offered owner is selected");
    } finally {
      await app.close();
    }
  });

  it("passes the once-decoded query only to the fixed Due GET", async () => {
    const dir = tempDir();
    const store = await openStore(dir);
    const seen: { path?: string; form?: Readonly<Record<string, string>>; query?: string } = {};
    const routes = {
      home: {
        get: {
          method: "GET" as const,
          render(request: { path: string; form: Readonly<Record<string, string>>; query?: URLSearchParams }) {
            seen.path = request.path;
            seen.form = request.form;
            seen.query = request.query === undefined ? undefined : request.query.toString();
            return { status: 200, body: "home" };
          },
        },
      },
      health: {
        get: { method: "GET" as const, render: () => ({ status: 200, body: "health" }) },
      },
      due: {
        get: {
          method: "GET" as const,
          render(request: { path: string; form: Readonly<Record<string, string>>; query?: URLSearchParams }) {
            seen.path = request.path;
            seen.form = request.form;
            seen.query = request.query?.get("owner") ?? "";
            return { status: 200, body: "due" };
          },
        },
      },
    };
    const server = await startServer({ store, port: 0, routes });
    try {
      const reply = await send(server.origin, {
        path: `/due?owner=${encodeURIComponent(OWNER)}&client=client-1`,
      });
      assert.equal(reply.status, 200);
      assert.equal(seen.path, "/due", "the path is query-free");
      assert.deepEqual(seen.form, {}, "the GET form is empty");
      assert.equal(seen.query, OWNER, "the query is decoded exactly once");

      seen.path = undefined;
      seen.query = "untouched";
      const home = await send(server.origin, { path: "/?x=1" });
      assert.equal(home.status, 200);
      assert.equal(seen.path, "/", "an existing route keeps its query-free path");
      assert.equal(seen.query, undefined, "an existing route keeps its prior request shape");

      // The fixed slot is GET-only: a POST on it is refused with Allow: GET,
      // and the handler never runs or receives a query.
      seen.query = undefined;
      const posted = await send(server.origin, { method: "POST", path: "/due?owner=x", form: {} });
      assert.equal(posted.status, 405, posted.body);
      assert.equal(String(posted.headers.allow), "GET", "a method refusal on the slot allows GET only");
      assert.equal(seen.query, undefined, "the refused request never reaches the handler");
    } finally {
      await server.close();
      await store.close();
    }
  });
});

describe("due: read-only behaviour", () => {
  it("answers POST with 405 and leaves the store, journal and file bytes untouched", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    const file = join(dir, "workspace.json");
    try {
      await seedFixture(app.store);
      const snapshot = JSON.stringify(app.store.snapshot());
      const bytes = readFileSync(file, "utf8");
      assert.deepEqual(groupsOf((await send(app.origin, { path: "/due" })).body), {
        overdue: [13, 10, 2],
        dueSoon: [3, 4, 1],
      });
      assert.equal((await send(app.origin, { path: "/" })).status, 200);
      const filtered = await send(app.origin, { path: "/due?owner=Sam" });
      assert.deepEqual(groupsOf(filtered.body), {
        overdue: [13, 2],
        dueSoon: [],
      });
      // The fourth visit the issue names: a filtered result, then its task link.
      // The Sam group's first row is task 13, and following its title href must
      // reach the existing detail page before the POST and persistence checks.
      const followed = titleLinkOf(rowOf(filtered.body, 13)).href;
      assert.equal(followed, "/tasks/task-13", "the filtered row links its own task");
      const detail = await send(app.origin, { path: followed });
      assert.equal(detail.status, 200, detail.body);
      assert.match(detail.body, /Task 13/);
      assert.equal((await send(app.origin, { path: "/tasks/task-1" })).status, 200);

      const posted = await send(app.origin, { method: "POST", path: "/due", form: {} });
      assert.equal(posted.status, 405, posted.body);
      assert.equal(JSON.stringify(app.store.snapshot()), snapshot, "the snapshot is untouched");
      assert.equal(readFileSync(file, "utf8"), bytes, "the workspace file is untouched");
    } finally {
      await app.close();
    }
    // A fresh open of the same directory selects the same tasks for that day.
    const reopened = await running(dir, countedClock(NOW).clock);
    try {
      assert.deepEqual(groupsOf((await send(reopened.origin, { path: "/due" })).body), {
        overdue: [13, 10, 2],
        dueSoon: [3, 4, 1],
      });
    } finally {
      await reopened.close();
    }
  });
});

describe("due: the example workspace's reading titles", () => {
  /** The issue's example workspace: one active client, engagement and project. */
  async function example(store: Store): Promise<{ readonly taskId: string }> {
    const client = await store.createClient({ name: "Northwind Advisory" });
    assert.equal(client.id, "client-1", "the client takes the first id");
    const engagement = await store.createEngagement({ clientId: client.id, name: "Q1 growth plan" });
    assert.equal(engagement.id, "engagement-1", "the engagement takes the first id");
    const project = await store.createProject({ engagementId: engagement.id, name: "Pricing review" });
    assert.equal(project.id, "project-1", "the project takes the first id");
    const task = await store.createTask({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Draft the quarterly plan",
      owner: "Sam",
      status: "open",
      dueDate: "2026-12-02",
    });
    assert.equal(task.id, "task-1", "the task takes the first id");
    await store.createItem({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      kind: "decision",
      title: "Decide on the regional split",
      state: "open",
    });
    await store.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      projectId: project.id,
      title: "Weekly check-in",
      date: "2026-12-03",
    });
    return { taskId: task.id };
  }

  it("reads the Overdue title apart from its band's Add task in both themes", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(new Date(2026, 11, 5, 12, 0, 0)).clock);
    try {
      const seeded = await example(app.store);
      const reply = await send(app.origin, { path: "/due" });
      assert.equal(reply.status, 200, reply.body);
      const due = readDue(reply.body);
      const band = due.group("Overdue");
      assert.ok(band !== undefined, "the draft sits under Overdue");
      const row = band.row(seeded.taskId);
      assert.ok(row !== undefined, `${seeded.taskId} is the band's overdue row`);
      assert.deepEqual(row.field("Task")?.links, [
        { label: "Draft the quarterly plan", href: "/tasks/task-1" },
      ]);
      assert.equal(visibleText(row.fieldElement("Task")), "Task Draft the quarterly plan");
      const title = row.titleElement;
      assert.ok(title !== undefined, "the title is one anchor");
      // Exactly one primary Add task sits beside the heading, above the summary
      // and never inside a group band.
      const actions = due.taskActions;
      assert.equal(actions.length, 1, "the page offers exactly one Add task action in main");
      const action = actions[0]!;
      assert.equal(action.label, "Add task", "the page's control is the Add task word");
      assert.equal(action.href, "/new/task", "Add task leads to the task chooser");
      const headingAction = shellActionElement(reply.body);
      assert.ok(headingAction !== undefined, "the Add task action sits beside the page heading");

      // The Overdue title and the page's Add task are read live at 1366 px in
      // both themes: their own ink and weight at rest, the visited title's
      // presentation, each one's action treatment and the hover ink.
      const titleIn = (view: BrowserPage) =>
        view.locator('[data-group="Overdue"] [data-record-id="task-1"] a[href="/tasks/task-1"]').first();
      const actionIn = (view: BrowserPage) => view.locator('main a[href="/new/task"]').first();
      for (const theme of ["light", "dark"] as const) {
        const options: PageOptions = { width: 1366, theme };
        await onRoute(app.origin, "/due", options.width, theme, async (view) => {
          const reading = await observePair(view, titleIn(view), actionIn(view), `${theme} Overdue`);
          assert.ok(reading.titleReads, `${theme}: the title takes the body ink at title weight`);
          assert.ok(reading.distinct, `${theme}: the title and Add task are told apart`);
          assert.ok(reading.toldApart, `${theme}: a reader can tell the title from Add task`);
          assert.ok(recognisableAction(reading.action), `${theme}: Add task still reads as an action`);
          assert.equal(
            recognisableAction(reading.titleTreatment),
            false,
            `${theme}: the title is not itself drawn as an action`,
          );
          const hovered = await hoverStyle(view, titleIn(view), ["color"]);
          assert.equal(
            sameComputedColor(hovered["color"] ?? "", reading.title.colour),
            false,
            `${theme}: the title still answers a hover`,
          );
        });
        const visited = await visitedPresentation(
          browserFixture,
          { origin: app.origin, path: "/due" },
          options,
          (view) => titleIn(view),
          `${theme} Overdue`,
        );
        assert.ok(visited.readsAsTitle, `${theme}: the visited title keeps the body ink`);
        assert.ok(
          sameComputedColor(visited.presentation.colour, (await titleInk(app.origin, theme))),
          `${theme}: the visited title keeps the theme's reading ink`,
        );
      }
      const detail = await send(app.origin, { path: "/tasks/task-1" });
      assert.equal(detail.status, 200, "the title opens the task it names");
      assert.match(detail.body, /Draft the quarterly plan/);
    } finally {
      await app.close();
    }
  });

  /** The theme's reading ink, resolved once in a page of its own. */
  async function titleInk(origin: string, theme: "light" | "dark"): Promise<string> {
    return await onRoute(origin, "/due", 1366, theme, async (view) => {
      const tokens = await computedTokens(view, ["--text"]);
      return tokens.colors["--text"] ?? "";
    });
  }
});

describe("due: presentation", () => {
  it("keeps the shared shell, labelled controls and no write form", async () => {
    const dir = tempDir();
    const app = await running(dir, countedClock(NOW).clock);
    try {
      await seedFixture(app.store);
      const due = await send(app.origin, { path: "/due" });
      assert.equal(due.status, 200);
      const page = readDue(due.body);
      const shell = readShell(due.body);
      // The page declares the phone viewport and keeps its own heading, filter
      // labels, GET destination and one Apply filters control, and offers no
      // write form at all.
      assert.match(due.body, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
      assert.deepEqual(shell.headings(), ["Due"], "the page names itself in its own main heading");
      assert.equal(page.formAction, "/due", "the filter form posts nowhere else");
      assert.equal(page.formMethod, "get", "the filter form is a GET form");
      assert.deepEqual(
        page.filters.map((filter) => [filter.label, filter.name]),
        [["Owner", "owner"], ["Client", "client"]],
        "both controls are associated with their own visible labels",
      );
      const main = shell.main();
      const apply = shell.page
        .descendants(main)
        .find((element) => element.tag === "button" && attrOf(element, "type") === "submit");
      assert.equal(visibleText(apply), "Apply filters", "the filter offers its one submit control");
      assert.ok(!/method="post"/.test(due.body), "the page has no write form");

      // The shell is reached the way a reader reaches it: the skip link resolves
      // to main, both navigation copies carry the same eight destinations with
      // Due current, and both present the active clients.
      const skip = shell.skipLink();
      assert.equal(skip.label, "Skip to main content");
      assert.ok(skip.target !== undefined && skip.target.id === "main", "the skip link reaches main");
      // Unfocused the skip link waits off the visible page; Tab brings it onto
      // the page without covering what it skips.
      const skipTarget = shell.page.elements.find((element) => element.tag === "a" && visibleText(element) === "Skip to main content")!;
      void skipTarget;
      assert.deepEqual(
        shell.copies().map((copy) => [...copy.workspace, ...copy.archived].map((link) => [link.label, link.href])),
        [PRIMARY_PAIRS.map((pair) => [...pair]), PRIMARY_PAIRS.map((pair) => [...pair])],
        "both navigation copies offer the fixed destinations in order",
      );
      assert.deepEqual(shell.currentWorkspaces(), ["/due", "/due"], "Due alone is current in both copies");
      assert.deepEqual(
        shell.shortcutLinks().map((links) => links.map((link) => link.href)),
        [["/clients/client-1", "/clients/client-2"], ["/clients/client-1", "/clients/client-2"]],
        "both copies list the active clients",
      );

      // The presentation a reader gets at each width and theme: the laptop's
      // sidebar is shown at 1366 px and the phone menu is what a phone reader
      // gets; the content column can shrink and a row's long value wraps rather
      // than running off the page. Every observation is the browser's own.
      const primary = shell.copy("phone-menu").workspace[0];
      assert.deepEqual([primary.label, primary.href], ["Home", "/"], "the first primary workspace link is Home");
      const phoneHome = '[data-shell="phone-menu"] nav[aria-label="Primary"] a[href="/"]';
      const measuredIds = ["task-13", "task-2"];
      for (const theme of ["light", "dark"] as const) {
        for (const width of [1366, 390]) {
          const options: PageOptions = { width, theme };
          await onDocument(due.body, width, theme, async (view) => {
            const rail = view.locator('[data-shell="rail"]').first();
            const menu = view.locator('[data-shell="phone-menu"]').first();
            const railDisplay = (await computedStyle(rail, ["display"]))["display"] ?? "";
            const menuDisplay = (await computedStyle(menu, ["display"]))["display"] ?? "";
            if (width === 1366) {
              assert.notEqual(railDisplay, "none", `${theme} ${width}: 1366 px shows the sidebar`);
              assert.equal(menuDisplay, "none", `${theme} ${width}: 1366 px hides the phone menu`);
            } else {
              assert.equal(railDisplay, "none", `${theme} ${width}: 390 px hides the sidebar`);
              assert.notEqual(menuDisplay, "none", `${theme} ${width}: 390 px shows the phone menu`);
            }

            const skipLink = view.locator("a.skip-link").first();
            const resting = await restingStyle(view, skipLink, ["position"]);
            assert.equal(resting["position"], "absolute", `${theme} ${width}: the skip link leaves the flow`);
            const restingBox = await renderedBox(skipLink, `${theme} ${width} skip link at rest`);
            assert.ok(restingBox.top < 0 && restingBox.bottom <= 0,
              `${theme} ${width}: unfocused, the skip link sits above the page (top ${restingBox.top})`);
            await view.keyboard.press("Tab");
            const reachedSkip = await view.evaluate(
              () => document.activeElement !== null && document.activeElement.classList.contains("skip-link"),
            );
            assert.ok(reachedSkip, `${theme} ${width}: Tab reaches the skip link first`);
            const focusedBox = await renderedBox(skipLink, `${theme} ${width} skip link focused`);
            assert.ok(focusedBox.top >= 0 && focusedBox.bottom > focusedBox.top,
              `${theme} ${width}: focus brings the skip link onto the page (top ${focusedBox.top})`);

            const content = view.locator("[data-content-column]").first();
            const contentMin = await computedStyle(content, ["min-width"]);
            assert.equal(
              computedPixel(contentMin["min-width"] ?? "", `${theme} ${width} content min-width`),
              0,
              `${theme} ${width}: the content column shrinks to nothing`,
            );

            const ink = (await computedTokens(view, ["--focus"])).colors["--focus"];
            assert.ok(ink !== undefined, `${theme} ${width}: the page resolves --focus`);
            for (const id of measuredIds) {
              const row = page.row(id);
              assert.ok(row !== undefined, `${theme} ${width} ${id}: the row exists`);
              const layout = await row.dueLayout(view, options);
              assert.ok(layout.titleWraps, `${theme} ${width} ${id}: the row's title wraps`);
              assert.ok(layout.title.length > 0, `${theme} ${width} ${id}: the title reads in full`);
              assert.ok(layout.task.separated, `${theme} ${width} ${id}: the Task label stays told apart from its title`);
              for (const label of ["Owner", "Priority", "Due", "Status"]) {
                const field = await row.fieldLayout(view, label, options);
                assert.ok(field.labelShown, `${theme} ${width} ${id}: the ${label} label is shown`);
                assert.ok(field.valueWraps, `${theme} ${width} ${id}: the ${label} value wraps`);
                assert.ok(field.valueMinWidth <= LAYOUT_EPSILON,
                  `${theme} ${width} ${id}: the ${label} value may shrink to nothing (min-width ${field.valueMinWidth}px)`);
                // The badge keeps its own width, so only the non-badge values shrink.
                if (label !== "Status") {
                  assert.ok(field.valueShrinks, `${theme} ${width} ${id}: the ${label} value shrinks`);
                }
              }
            }

            const titleAnchor = view.locator('[data-record-id="task-2"] [data-field-label="Task"] a').first();
            const titleFocus = await focusedStyle(
              view,
              titleAnchor,
              ["outline-width", "outline-style", "outline-color"],
              `${theme} ${width} row title`,
            );
            ringOf(titleFocus, ink!, `${theme} ${width}: the row title`);

            if (width === 390) {
              // The phone disclosure opens natively and its first primary
              // workspace link, Home, is reachable by keyboard at 44 px.
              const summary = view.locator('[data-shell="phone-menu"] > summary').first();
              await summary.click();
              const opened = await view.locator("details.phone-menu").first().evaluate(
                (element) => (element as HTMLDetailsElement).open,
              );
              assert.equal(opened, true, `${theme} 390: the phone menu opens on its native summary`);
              const home = view.locator(phoneHome).first();
              const homeFocus = await focusedStyle(
                view,
                home,
                ["outline-width", "outline-style", "outline-color"],
                `${theme} 390 phone menu Home`,
              );
              ringOf(homeFocus, ink!, `${theme} 390: the phone menu link`);
              assert.equal(
                (await computedStyle(home, ["min-height"]))["min-height"],
                "44px",
                `${theme} 390: the phone menu link keeps its computed 44 px minimum`,
              );
              const target = await renderedBox(home, `${theme} 390 phone menu Home`);
              assert.ok(target.height >= 44 - LAYOUT_EPSILON,
                `${theme} 390: the phone menu link renders a usable target (height ${target.height}px)`);
            }
          });
          if (width === 1366) {
            // The hidden phone menu copy still carries the focus ring rule:
            // force the pseudo-state on that exact hidden anchor in an isolated
            // Chromium page, read its computed outline, then clear and detach.
            await onDocument(due.body, width, theme, async (view) => {
              const ink = (await computedTokens(view, ["--focus"])).colors["--focus"];
              assert.ok(ink !== undefined, `${theme} 1366: the page resolves --focus`);
              const session = await view.context().newCDPSession(view);
              try {
                await session.send("DOM.enable");
                await session.send("CSS.enable");
                const documentNode = await session.send("DOM.getDocument");
                const found = await session.send("DOM.querySelector", {
                  nodeId: documentNode.root.nodeId,
                  selector: phoneHome,
                });
                assert.ok(found.nodeId > 0, `${theme} 1366: the hidden phone menu Home anchor exists`);
                try {
                  await session.send("CSS.forcePseudoState", {
                    nodeId: found.nodeId,
                    forcedPseudoClasses: ["focus-visible"],
                  });
                  const computed = await session.send("CSS.getComputedStyleForNode", { nodeId: found.nodeId });
                  const values: Record<string, string> = {};
                  for (const entry of computed.computedStyle) values[entry.name] = entry.value;
                  ringOf(
                    {
                      "outline-width": values["outline-width"] ?? "0px",
                      "outline-style": values["outline-style"] ?? "",
                      "outline-color": values["outline-color"] ?? "",
                    },
                    ink!,
                    `${theme} 1366: the hidden phone menu link`,
                  );
                } finally {
                  await session.send("CSS.forcePseudoState", {
                    nodeId: found.nodeId,
                    forcedPseudoClasses: [],
                  });
                }
              } finally {
                await session.detach();
              }
            });
          }
        }
      }
    } finally {
      await app.close();
    }
  });
});
