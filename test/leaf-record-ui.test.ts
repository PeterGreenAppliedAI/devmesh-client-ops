/**
 * The three production leaf detail pages — a task, a work item and a meeting —
 * read as the operator reads them: over ordinary loopback HTTP, from the pages
 * the application registers itself.
 *
 * Every assertion is made against the rendered document, never against a
 * helper's internals: one `h1`, the real ancestry in `nav[aria-label=Location]`,
 * `main` opening on the `.summary` surface that carries the escaped record
 * title and the page's one filled `Edit` action, then separately headed detail
 * sections. The reference day is fixed at 2028-03-01 through the injected clock
 * `registerRoutes` accepts, so a due date of 2028-02-29 is literally yesterday
 * and a date inside the +7 day window is Due soon.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { showParagraph, workList } from "../src/work-pages.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { registerRoutes } from "../src/index.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ClientPage } from "./client-page.ts";
import { readForm } from "./form-page.ts";
import { readScopedHistorySwitch } from "./history-page.ts";
import { readRecord, type RecordPage } from "./record-page.ts";
import { attrOf, glyphIn, graphicsAround, visibleText, type PageElement } from "./page-reader.ts";
import {
  browserStyles,
  computedContrast,
  computedTokens,
  isPaintedColor,
  sameComputedColor,
  type BrowserPage,
  type Theme,
} from "./browser-styles.ts";

// ---------------------------------------------------------------------------
// The temporary workspaces and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "leaf-record-ui-"));
  roots.push(dir);
  return dir;
}

/** A clock pinned at midday on 2028-03-01, so no timezone shift can move the day. */
function fixedClock(): () => Date {
  return () => new Date(2028, 2, 1, 12, 0, 0);
}

/**
 * Install one fixed system clock for a test by replacing the global `Date`
 * with a subclass that answers the injected clock's instant for every no-argument
 * construction and for `Date.now()`. The pages under test read the real system
 * clock, so fixing that one clock is what makes their reference day stable: a
 * second, separate clock injected into the routes could not mask a disagreement
 * between the page's day and its rows' days, because there is only one clock.
 * Every read is counted, so a page reading the day more than once is visible.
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
  readonly bytes: Buffer;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly origin?: string;
  readonly form?: Record<string, string>;
  /** The browser's cookies, sent as one header so a remembered choice arrives. */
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
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = options.origin ?? base;
  }
  if (options.cookie !== undefined) headers.cookie = options.cookie;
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
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: bytes.toString("utf8"),
            bytes,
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
  // The pages read the system clock, so a fixed day is installed as the one
  // system clock rather than injected into a second one.
  const restore = options.now === undefined ? () => {} : withSystemClock(options.now, options.onRead);
  const store = await openStore(tempDir());
  const routes = registerRoutes(store);
  const server = await startServer({ store, port: 0, routes });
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

/** The one lazy headless browser this file's live-page observations run in. */
const browserFixture = browserStyles();

/** The leading decorative graphics a record header draws before its title. */
function headerLeadingGraphics(record: RecordPage): PageElement[] {
  const summary = record.summary();
  const heading = record.heading();
  const isGraphic = (element: PageElement): boolean =>
    element.tag === "svg" || attrOf(element, "aria-hidden") !== "";
  return record.page
    .descendants(summary)
    .filter((element) => record.order(element) < record.order(heading))
    .filter((element) => {
      const parent = element.ancestors[element.ancestors.length - 1];
      return isGraphic(element) && (parent === undefined || !isGraphic(parent));
    });
}

// ---------------------------------------------------------------------------
// Reading a rendered document
// ---------------------------------------------------------------------------

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Escape text the way the page does, for matching a literal value. */
function literal(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The document's one `<main>` element, from its opening tag to its close. */
function mainOf(document: string): string {
  const start = document.indexOf('<main id="main"');
  assert.ok(start >= 0, "the document renders a main landmark");
  const end = document.indexOf("</main>", start);
  assert.ok(end > start, "the main landmark is closed");
  return document.slice(start, end);
}

/** The `main` content, from its opening tag's content to its close. */
function mainBody(document: string): string {
  const main = mainOf(document);
  const open = main.indexOf(">") + 1;
  return main.slice(open);
}

/**
 * The record header: the one marked summary surface of `main`, from its own
 * opening tag to its closing tag. It carries the shell's `h1`, the labelled
 * facts and the record's one Edit action.
 */
function summaryOf(document: string): string {
  const body = mainBody(document);
  const start = body.indexOf('data-record="summary"');
  assert.ok(start >= 0, "main opens on the marked record header");
  const open = body.lastIndexOf("<", start);
  const tag = /^<(header|div|section)\b/.exec(body.slice(open));
  assert.notEqual(tag, null, "the marked summary surface is a block element");
  const close = `</${tag![1]}>`;
  const end = body.indexOf(close, start);
  assert.ok(end > start, "the summary surface is closed");
  return body.slice(open, end + close.length);
}

/** Every `h2` heading of `main`, in document order. */
function headingsOf(document: string): readonly string[] {
  return [...mainBody(document).matchAll(/<h2>([\s\S]*?)<\/h2>/g)].map((match) => unescapeHtml(match[1]));
}

/** One labelled summary fact's raw `dd` markup. */
function factOf(document: string, label: string): string | null {
  const match = new RegExp(`<dt>${literal(escapeHtml(label))}</dt><dd>([\\s\\S]*?)</dd>`).exec(summaryOf(document));
  return match === null ? null : match[1];
}

/** The text of one labelled summary fact. */
function factText(document: string, label: string): string {
  const raw = factOf(document, label);
  assert.notEqual(raw, null, `the summary carries a ${label} fact`);
  return unescapeHtml(raw!.replace(/<[^>]*>/g, ""));
}

/** One detail section's body, from its `h2` to the next heading. */
function sectionOf(document: string, title: string): string {
  const body = mainBody(document);
  const heading = `<h2>${literal(escapeHtml(title))}</h2>`;
  const start = body.indexOf(heading);
  assert.ok(start >= 0, `the page renders a ${title} section`);
  const rest = body.slice(start + heading.length);
  const next = rest.indexOf("<h2>");
  return next < 0 ? rest : rest.slice(0, next);
}

/** The text of a section, tags stripped and entities resolved. */
function sectionText(document: string, title: string): string {
  return unescapeHtml(sectionOf(document, title).replace(/<[^>]*>/g, "")).trim();
}

/** The single `h1`'s text. */
function headingText(document: string): string {
  const all = [...document.matchAll(/<h1>([\s\S]*?)<\/h1>/g)];
  assert.equal(all.length, 1, "the document renders exactly one h1");
  return unescapeHtml(all[0][1]);
}

/**
 * The linked ancestry entries inside `nav[aria-label=Location]`, in order. The
 * landmark also names the Workspace root and the current section as text, so
 * only its real linked destinations are returned here.
 */
function locationLinks(document: string): readonly { readonly label: string; readonly href?: string }[] {
  const nav = /<nav class="breadcrumb" aria-label="Location"><ol>([\s\S]*?)<\/ol><\/nav>/.exec(document);
  assert.notEqual(nav, null, "the document renders a Location breadcrumb");
  const entries: { label: string; href?: string }[] = [];
  for (const match of nav![1].matchAll(/<li>([\s\S]*?)<\/li>/g)) {
    const link = /<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(match[1]);
    if (link === null) {
      // The root and the current place are text: they carry no ancestor href.
      const named = /<span[^>]*>([\s\S]*?)<\/span>/.exec(match[1]);
      assert.notEqual(named, null, "a Location entry is a link or a named place");
      continue;
    }
    const label = link[2].replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, "");
    entries.push({ label: unescapeHtml(label), href: unescapeHtml(link[1]) });
  }
  return entries;
}

/** One rendered anchor: its href and its text. */
interface Anchor {
  readonly href: string;
  readonly label: string;
}

/** Every anchor of a fragment, in document order. */
function anchorsOf(fragment: string): readonly Anchor[] {
  return [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => {
    const href = /\bhref="([^"]*)"/.exec(match[1]);
    assert.notEqual(href, null, "every anchor carries an href");
    return { href: unescapeHtml(href![1]), label: unescapeHtml(match[2].replace(/<[^>]*>/g, "")) };
  });
}

/** The one anchor a fragment labels exactly `label`. */
function anchorLabelled(fragment: string, label: string): Anchor {
  const found = anchorsOf(fragment).filter((anchor) => anchor.label === label);
  assert.equal(found.length, 1, `exactly one ${label} anchor`);
  return found[0];
}

/** One `li.row` of a compact list, from its opening tag to its close. */
function rowsOf(fragment: string): readonly string[] {
  return [...fragment.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

/** The single row of a list whose detail link names `href`. */
function rowFor(fragment: string, href: string): string {
  const rows = rowsOf(fragment).filter((row) => row.includes(`href="${escapeHtml(href)}"`));
  assert.equal(rows.length, 1, `exactly one row links ${href}`);
  return rows[0];
}

/** One engagement page with a remembered history choice, so revealed rows are drawn. */
async function engagementWith(origin: string, path: string, cookie: string): Promise<string> {
  const reply = await send(origin, { path, cookie });
  assert.equal(reply.status, 200, `${path} answers with ${cookie}`);
  return reply.body;
}

// ---------------------------------------------------------------------------
// Fixtures: one engagement with a project, tasks, an item and a meeting
// ---------------------------------------------------------------------------

/** The ids and names a seeded workspace hands back. */
interface Seeded {
  readonly clientId: string;
  readonly clientName: string;
  readonly engagementId: string;
  readonly engagementName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly taskId: string;
  readonly doneTaskId: string;
  readonly itemId: string;
  readonly meetingId: string;
}

/**
 * Seed one client, one engagement with one project, a waiting high-priority
 * task due 2028-02-29 — the day before the fixed reference day — a done task, a
 * closed follow-up item and a meeting on 2028-02-29. The waiting task's title
 * carries angle brackets so escaped text is distinguishable from markup, and
 * its context is a date-shaped string that a row must never read as a date.
 */
async function seedWorkspace(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Northwind" });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Retainer",
    status: "active",
  });
  const project = await store.createProject({
    engagementId: engagement.id,
    name: "Rollout",
    status: "active",
  });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Write <brief>",
    status: "waiting",
    priority: "high",
    owner: "Sam",
    dueDate: "2028-02-29",
    context: "Keep 2027-01-01",
  });
  const doneTask = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Sent the brief",
    status: "done",
    priority: "low",
    owner: "Sam",
    dueDate: "2028-02-27",
  });
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "follow_up",
    title: "Chase the brief",
    context: "Ask Sam on Monday",
    state: "closed",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Kickoff",
    date: "2028-02-29",
    notes: "Agreed the scope.",
  });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Draft the brief",
    status: "open",
    priority: "normal",
    owner: "Sam",
    dueDate: "2028-02-29",
  });
  return {
    clientId: client.id,
    clientName: client.name,
    engagementId: engagement.id,
    engagementName: engagement.name,
    projectId: project.id,
    projectName: project.name,
    taskId: task.id,
    doneTaskId: doneTask.id,
    itemId: item.id,
    meetingId: meeting.id,
  };
}

// ---------------------------------------------------------------------------
// The leaf pages: summary first, one h1, real ancestry, one Edit action
// ---------------------------------------------------------------------------

describe("leaf record pages: one summary before every detail section", () => {
  it("puts the summary first on each detail GET, with the title, one Edit action and headed sections", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const leaves = [
        {
          path: `/tasks/${seeded.taskId}`,
          title: "Write <brief>",
          editLabel: "Edit task",
          editHref: `/tasks/${seeded.taskId}/edit`,
          glyph: "pause",
          sections: ["Context", "Notes", "Record management"],
          ancestry: [
            { label: "Northwind", href: `/clients/${seeded.clientId}` },
            { label: "Retainer", href: `/engagements/${seeded.engagementId}` },
            { label: "Rollout", href: `/projects/${seeded.projectId}` },
          ],
        },
        {
          path: `/items/${seeded.itemId}`,
          title: "Chase the brief",
          editLabel: "Edit work item",
          editHref: `/items/${seeded.itemId}/edit`,
          glyph: "",
          sections: ["Context", "Record management"],
          ancestry: [
            { label: "Northwind", href: `/clients/${seeded.clientId}` },
            { label: "Retainer", href: `/engagements/${seeded.engagementId}` },
          ],
        },
        {
          path: `/meetings/${seeded.meetingId}`,
          title: "Kickoff",
          editLabel: "Edit meeting",
          editHref: `/meetings/${seeded.meetingId}/edit`,
          glyph: "",
          sections: ["Notes", "Sources"],
          ancestry: [
            { label: "Northwind", href: `/clients/${seeded.clientId}` },
            { label: "Retainer", href: `/engagements/${seeded.engagementId}` },
            { label: "Rollout", href: `/projects/${seeded.projectId}` },
          ],
        },
      ];
      for (const leaf of leaves) {
        const page = await send(server.origin, { path: leaf.path });
        assert.equal(page.status, 200, `${leaf.path} answers`);
        const record = readRecord(page.body);
        // The one h1 names the record; it sits inside the record header, which
        // opens main and carries the labelled facts and the one Edit action, so
        // the title, the facts and the action are never spread over two surfaces.
        assert.equal(record.title(), unescapeHtml(leaf.title), `${leaf.path} has one h1 naming the record`);
        assert.equal(record.main().children[0], record.summary(), `${leaf.path} opens main with its record header`);
        const mainHeadings = record.page.descendants(record.main()).filter((element) => element.tag === "h1");
        assert.deepEqual(mainHeadings, [record.heading()], `${leaf.path} keeps the one heading in its record header`);
        assert.equal(record.inSummary(record.heading()), true, `${leaf.path} puts the one heading inside the summary`);
        assert.ok(
          record.order(record.heading()) < record.order(record.factsScope()),
          `${leaf.path} puts its facts below the heading`,
        );
        // The title is stated once, by the one heading; the summary carries no
        // Title fact and the linked ancestry supplies the parents once.
        assert.equal(record.hasFact("Title"), false, `${leaf.path} has no Title fact`);
        // The header draws one leading decorative title symbol: the task list's
        // own status symbol for a task, the family icon for the other families.
        const leading = headerLeadingGraphics(record);
        assert.equal(leading.length, 1, `${leaf.path} draws one leading title symbol`);
        assert.equal(glyphIn(record.summary()), leaf.glyph, `${leaf.path} names its title symbol`);
        // The record's one action in its header is the Edit itself.
        assert.deepEqual(record.edit(), { label: leaf.editLabel, href: leaf.editHref }, `${leaf.path} edits its own record`);
        const headerLinks = record.page.links(record.summary());
        assert.equal(
          headerLinks.filter((anchor) => anchor.href === leaf.editHref).length,
          1,
          `${leaf.path} has one Edit in its summary`,
        );
        assert.equal(
          headerLinks.length,
          record.page.links(record.factsScope()).length + 1,
          `${leaf.path} offers no other action in its header`,
        );
        assert.deepEqual(
          record.page.links(record.main()).filter((anchor) => /\/new(?:[?/]|$)/.test(anchor.href ?? "")),
          [],
          `${leaf.path} offers no filled creation action`,
        );
        // The rendered action emphasis is checked alongside the reader-based
        // lookups: the record's one action is the shared secondary Edit, never
        // a filled primary slot. Work items and meetings carry no other form, so
        // the whole page is checked; a task's Notes section posts its own form,
        // so the task is checked header-first and its Notes form action is
        // checked separately below.
        const headerOnly = leaf.path.startsWith("/tasks/");
        assert.equal(
          ((headerOnly ? summaryOf(page.body) : page.body).match(/class="action-primary[^"]*"/g) ?? []).length,
          0,
          `${leaf.path} offers no filled action${headerOnly ? " in its header" : ""}`,
        );
        if (headerOnly) {
          // The task's Edit destination is the one checked above; the only
          // filled action left on the page is its Notes form's own action.
          assert.equal(
            (sectionOf(page.body, "Notes").match(/class="action-primary[^"]*"/g) ?? []).length,
            (page.body.match(/class="action-primary[^"]*"/g) ?? []).length,
            `${leaf.path} fills only its Notes form action`,
          );
        }
        assert.equal((summaryOf(page.body).match(/class="action-secondary[^"]*"/g) ?? []).length, 1, `${leaf.path} has one Edit in its summary`);
        // Every headed section follows the summary.
        assert.deepEqual(record.sectionTitles(), leaf.sections, `${leaf.path} heads its sections after the summary`);
        // The Location landmark carries the real ancestry, then the current page.
        assert.deepEqual(
          record.ancestry().map((entry) => ({ label: entry.label, href: entry.href })),
          leaf.ancestry,
          `${leaf.path} shows its ancestry`,
        );
        // Following the Edit anchor reaches the record's own form and native save.
        const edit = record.edit();
        const form = await send(server.origin, { path: edit.href });
        assert.equal(form.status, 200, `${edit.href} renders`);
        assert.match(form.body, /<form[^>]*method="post"/i, `${edit.href} posts natively`);
        assert.match(form.body, /<button[^>]*type="submit"/i, `${edit.href} has a native save button`);
        // The page loads no script and offers the shell's skip link.
        assert.doesNotMatch(page.body, /<script\b/i, `${leaf.path} loads no script`);
        const skip = record.shell.skipLink();
        assert.equal(skip.label, "Skip to main content", `${leaf.path} offers the skip link`);
        assert.equal(skip.href, "#main", `${leaf.path} skips to the main landmark`);
        assert.equal(skip.target?.tag, "main", `${leaf.path} resolves its skip target`);
      }
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: the task summary at a fixed reference day", () => {
  it("shows the escaped title, warning Waiting, High, Sam, the semantic due date, Overdue and Edit task", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      assert.equal(page.status, 200);
      const summary = summaryOf(page.body);
      const record = readRecord(page.body);
      // The title's angle brackets are text, never markup, and it is stated
      // once: by the shell's single h1.
      assert.equal(headingText(page.body), "Write <brief>", "the h1 carries the escaped title");
      assert.equal(record.hasFact("Title"), false, "the summary has no Title fact");
      assert.ok(!page.body.includes("<brief>"), "the title's angle brackets never become markup");
      // The shell states the title once in its h1 inside the record header; the
      // facts below it never repeat it, so the summary carries no Title fact.
      assert.equal(mainBody(page.body).split("Write &lt;brief&gt;").length - 1, 1, "the title is stated once, by the h1");
      assert.ok(!sectionOf(page.body, "Context").includes("Write &lt;brief&gt;"), "the panels do not repeat the title");
      // Every fact in the record header, in the order a person reads it: the
      // stored fields, then the semantic due date, then the task's linked
      // placement, then the attention marker the fixed day earns.
      assert.deepEqual(
        record.facts().map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Waiting"],
          ["Priority", "High"],
          ["Owner", "Sam"],
          ["Due date", "Tue 29 Feb 2028"],
          ["Client", "Northwind"],
          ["Engagement", "Retainer"],
          ["Project", "Rollout"],
          ["Attention", "Overdue"],
        ],
        "the header states the stored fields, the due date, its linked parents and its attention",
      );
      // Waiting is a workflow state: the shared warning badge, human wording and tone.
      const summaryBadges = record.page
        .descendants(record.factsScope())
        .filter((element) => attrOf(element, "data-tone") !== "")
        .map((element) => [visibleText(element), attrOf(element, "data-tone")]);
      assert.deepEqual(
        summaryBadges,
        [["Waiting", "warning"], ["Overdue", "danger"]],
        "the two badge facts carry their words with their tones",
      );
      // Priority is neutral plain text, never a status badge.
      assert.equal(factText(page.body, "Priority"), "High");
      assert.doesNotMatch(factOf(page.body, "Priority")!, /<span class="badge/, "priority is not a badge");
      assert.equal(factText(page.body, "Owner"), "Sam");
      // The task's placement is stated once in its own header, as real links to
      // the stored client, engagement and project, with the plain stored names
      // because nothing in this task's chain repeats a name.
      const parentLinks = ["Client", "Engagement", "Project"].map((label) => {
        const fact = record.fact(label);
        const anchors = record.page.links(record.factsScope()).filter((anchor) => fact.value.includes(anchor.outer));
        assert.equal(anchors.length, 1, `the ${label} fact is one link`);
        return [label, visibleText(anchors[0]), anchors[0].href];
      });
      assert.deepEqual(parentLinks, [
        ["Client", "Northwind", `/clients/${seeded.clientId}`],
        ["Engagement", "Retainer", `/engagements/${seeded.engagementId}`],
        ["Project", "Rollout", `/projects/${seeded.projectId}`],
      ]);
      assert.ok(!summary.includes("No project"), "a placed task states no missing project");
      assert.equal(record.fact("Due date").datetime, "2028-02-29", "the due date carries its machine value");
      assert.equal(anchorLabelled(summary, "Edit task").href, `/tasks/${seeded.taskId}/edit`);
      // The context below the summary is exactly the stored text, once.
      assert.equal(sectionText(page.body, "Context"), "Keep 2027-01-01");
      assert.equal(page.body.split("Keep 2027-01-01").length - 1, 1, "the stored context appears once");
      // Location links the actual client, engagement and project in order.
      assert.deepEqual(
        locationLinks(page.body).map((entry) => entry.href),
        [
          `/clients/${seeded.clientId}`,
          `/engagements/${seeded.engagementId}`,
          `/projects/${seeded.projectId}`,
        ],
        "Location carries the real ancestry chain",
      );
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: a closed work item and its two vocabularies", () => {
  it("shows neutral Follow-up, success Closed and Edit work item, and its history row agrees", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/items/${seeded.itemId}` });
      assert.equal(page.status, 200);
      const summary = summaryOf(page.body);
      // Kind is stored vocabulary: neutral plain text, never a status tone.
      assert.equal(factText(page.body, "Kind"), "Follow-up");
      assert.doesNotMatch(factOf(page.body, "Kind")!, /<span class="badge/, "kind is plain text");
      assert.match(summary, /<span class="badge badge-success" data-tone="success">Closed<\/span>/);
      const edit = anchorLabelled(summary, "Edit work item");
      assert.equal(edit.href, `/items/${seeded.itemId}/edit`);
      // The engagement history's own row for this closed item shows the same
      // tones once the remembered Show closed choice reveals it.
      const engagementBody = await engagementWith(
        server.origin,
        `/engagements/${seeded.engagementId}`,
        "devmesh_show_closed=1",
      );
      const row = rowFor(engagementBody, `/items/${seeded.itemId}`);
      assert.match(row, /<span class="badge badge-success" data-tone="success">Closed<\/span>/);
      // The kind is stored vocabulary: plain text beside the title, never a badge.
      assert.ok(row.includes("Follow-up"), "the row words the kind");
      assert.doesNotMatch(row.split("</a>")[1] ?? "", /badge[^>]*>Follow-up/, "the kind is not a badge");
    } finally {
      await server.close();
    }
  });

  it("keeps work-item kind Waiting neutral while task status Waiting is warning", async () => {
    // A waiting-kind item shares its stored token with a waiting task status, so
    // the two pages and their rows must not borrow each other's tone.
    const { statusBadge, enumLabel } = await import("../src/ui-values.ts");
    assert.match(statusBadge("waiting"), /data-tone="warning"/, "a waiting workflow state is a warning badge");
    assert.equal(enumLabel("waiting"), "Waiting", "the shared vocabulary words it Waiting");
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const item = await server.store.createItem({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        kind: "waiting",
        title: "Wait on the client",
        state: "open",
      });
      const page = await send(server.origin, { path: `/items/${item.id}` });
      assert.equal(page.status, 200);
      assert.equal(factText(page.body, "Kind"), "Waiting");
      assert.doesNotMatch(factOf(page.body, "Kind")!, /<span class="badge/, "the waiting kind is plain text");
      // The item's own row in the engagement history keeps the kind neutral.
      const engagementBody = await engagementWith(
        server.origin,
        `/engagements/${seeded.engagementId}`,
        "devmesh_show_closed=1",
      );
      const row = rowFor(engagementBody, `/items/${item.id}`);
      // The waiting kind stays plain text; no badge takes the warning tone.
      assert.ok(row.includes("Waiting"), "the row words the kind");
      assert.doesNotMatch(row, /data-tone="warning">Waiting<\/span>/, "the kind never borrows the status tone");
      // The task page's own Waiting is still the warning badge.
      const task = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      assert.match(summaryOf(task.body), /data-tone="warning">Waiting<\/span>/);
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: the meeting summary and its sources", () => {
  it("shows the readable date, real parents and Edit meeting with no status badge, then Notes and Sources", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      assert.equal(page.status, 200);
      const summary = summaryOf(page.body);
      assert.ok(
        summary.includes('<time datetime="2028-02-29">Tue 29 Feb 2028</time>'),
        "the meeting date is semantic",
      );
      // The meeting's parents are the shell's Location links, once.
      assert.equal(factOf(page.body, "Client"), null, "the summary repeats no client fact");
      assert.equal(factOf(page.body, "Engagement"), null, "the summary repeats no engagement fact");
      assert.deepEqual(
        locationLinks(page.body).map((entry) => entry.href),
        [
          `/clients/${seeded.clientId}`,
          `/engagements/${seeded.engagementId}`,
          `/projects/${seeded.projectId}`,
        ],
        "Location links the actual parent chain",
      );
      assert.equal(factText(page.body, "Date"), "Tue 29 Feb 2028");
      assert.equal(page.body.split("Tue 29 Feb 2028").length - 1, 1, "the date appears once");
      assert.equal(anchorLabelled(summary, "Edit meeting").href, `/meetings/${seeded.meetingId}/edit`);
      // An active meeting carries no archive badge and no empty archive section.
      assert.doesNotMatch(summary, /data-tone="warning">Archived<\/span>/, "no archive badge on an active meeting");
      assert.deepEqual(headingsOf(page.body), ["Notes", "Sources"]);
      assert.equal(sectionText(page.body, "Notes"), "Agreed the scope.");
      // Sources: exactly one import action, before the missing-content sentence.
      const sources = sectionOf(page.body, "Sources");
      const imports = anchorsOf(sources).filter((anchor) => anchor.label === "Import transcript");
      assert.equal(imports.length, 1, "one Import transcript action on the page");
      assert.equal(imports[0].href, `/meetings/${seeded.meetingId}/transcripts/import`);
      assert.ok(
        sources.indexOf("Import transcript") < sources.indexOf("No transcript sources recorded yet."),
        "the import action precedes the empty sentence",
      );
      // Following it reaches the real import form.
      const form = await send(server.origin, { path: imports[0].href });
      assert.equal(form.status, 200);
      assert.match(form.body, /<form[^>]*method="post"/i);
      assert.match(form.body, /type="file"/);
    } finally {
      await server.close();
    }
  });

  it("keeps the one import action above the imported source's filename and format", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const before = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      const importHref = anchorLabelled(sectionOf(before.body, "Sources"), "Import transcript").href;
      const form = await send(server.origin, { path: importHref });
      assert.equal(form.status, 200);
      const action = /<form\b[^>]*\baction="([^"]*)"[^>]*>/i.exec(form.body);
      assert.notEqual(action, null, "the import form names its action");
      const enctype = /<form\b[^>]*\benctype="([^"]*)"[^>]*>/i.exec(form.body);
      assert.equal(enctype?.[1], "multipart/form-data", "the import form is a multipart form");
      const fileControl = /<input\b[^>]*\btype="file"[^>]*\bname="([^"]+)"[^>]*>/i.exec(form.body);
      assert.notEqual(fileControl, null, "the import form carries a file control");
      const boundary = "leaf-record-ui-boundary";
      const filename = "kickoff-notes.txt";
      const original = "Alice: The scope is agreed.";
      const parts = [
        `--${boundary}\r\nContent-Disposition: form-data; name="${fileControl![1]}"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${original}\r\n`,
        `--${boundary}--\r\n`,
      ].join("");
      const url = new URL(server.origin);
      const reply = await new Promise<Reply>((resolve, reject) => {
        const req = httpRequest(
          {
            host: url.hostname,
            port: Number(url.port),
            method: "POST",
            path: unescapeHtml(action![1]),
            headers: {
              host: url.host,
              origin: server.origin,
              "content-type": `multipart/form-data; boundary=${boundary}`,
              "content-length": Buffer.byteLength(parts),
            },
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              const bytes = Buffer.concat(chunks);
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: bytes.toString("utf8"), bytes });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(parts);
      });
      assert.equal(reply.status, 200, `a committed import answers its result page: ${reply.body.slice(0, 300)}`);
      assert.match(String(reply.headers["content-type"]), /^text\/html/, "the result page is HTML");
      const after = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      assert.equal(after.status, 200);
      const sources = sectionOf(after.body, "Sources");
      assert.equal(anchorsOf(sources).filter((a) => a.label === "Import transcript").length, 1, "one import action");
      assert.ok(sources.includes(escapeHtml(filename)), "the source's stored filename is listed");
      assert.ok(sources.includes("text"), "the source's stored format is listed");
      assert.ok(
        sources.indexOf("Import transcript") < sources.indexOf(escapeHtml(filename)),
        "the single import action precedes the listed source",
      );
      // The three read-only destinations of that row all reach real content.
      const row = sources.slice(sources.indexOf(escapeHtml(filename)));
      for (const label of ["Download original", "Extracted text", "Passages"]) {
        const anchor = anchorLabelled(row.split("</li>")[0], label);
        const view = await send(server.origin, { path: anchor.href });
        assert.equal(view.status, 200, `${label} answers`);
        if (label === "Download original") {
          assert.equal(view.bytes.toString("utf8"), original, "the original bytes come back unchanged");
        } else {
          assert.ok(view.body.includes("The scope is agreed."), `${label} shows the extracted text`);
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: archive notice and the single Restore", () => {
  it("gives a directly archived task and item a notice and one Restore in a POST to their unarchive URL", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      await server.store.setArchived("task", seeded.taskId, true);
      await server.store.setArchived("item", seeded.itemId, true);
      for (const leaf of [
        { path: `/tasks/${seeded.taskId}`, unarchive: `/tasks/${seeded.taskId}/unarchive` },
        { path: `/items/${seeded.itemId}`, unarchive: `/items/${seeded.itemId}/unarchive` },
      ]) {
        const page = await send(server.origin, { path: leaf.path });
        assert.equal(page.status, 200, `${leaf.path} stays reachable while archived`);
        const management = sectionOf(page.body, "Record management");
        assert.match(management, /<div class="archive-notice" role="status">/, `${leaf.path} shows a visible notice`);
        assert.ok(management.includes("This record carries its own archive flag."), `${leaf.path} says why`);
        const restores = [...management.matchAll(/<button[^>]*>\s*Restore\s*<\/button>/g)];
        assert.equal(restores.length, 1, `${leaf.path} offers exactly one Restore button`);
        const form = /<form\b([^>]*)>([\s\S]*?)<\/form>/.exec(management);
        assert.notEqual(form, null, `${leaf.path} renders the restore form`);
        assert.match(form![1], /\bmethod="post"/i, "the restore form posts");
        assert.equal(unescapeHtml(/\baction="([^"]*)"/.exec(form![1])![1]), leaf.unarchive, "the form targets its record");
        // The restore disclosure never coexists with a second archive control.
        assert.doesNotMatch(management, /class="archive-control"/, "a directly archived record has no archive disclosure");
        // Following the form restores the record.
        const restored = await send(server.origin, {
          method: "POST",
          path: leaf.unarchive,
          form: {},
        });
        assert.equal(restored.status, 303, `${leaf.unarchive} redirects`);
      }
    } finally {
      await server.close();
    }
  });

  it("gives an inherited meeting an Archived badge and a linked ancestor, with no meeting archive form", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      await server.store.setArchived("client", seeded.clientId, true);
      const page = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      assert.equal(page.status, 200);
      // The summary states the inherited state with the shared badge.
      assert.match(summaryOf(page.body), /<span class="badge badge-warning" data-tone="warning">Archived<\/span>/);
      const management = sectionOf(page.body, "Record management");
      assert.match(management, /<div class="archive-notice" role="status">/, "an inherited meeting shows the reason");
      const ancestor = anchorLabelled(management, "Northwind");
      assert.equal(ancestor.href, `/clients/${seeded.clientId}`, "the notice links the responsible ancestor");
      // A meeting carries no flag and no endpoint: zero direct archive or restore forms.
      assert.doesNotMatch(management, /<form\b/, "an inherited meeting has no direct archive or restore form");
      assert.equal(page.body.split("Restore").length - 1, 0, "no Restore anywhere on the meeting page");
      assert.doesNotMatch(page.body, /\/meetings\/[^"]*\/(un)?archive/, "no meeting archive endpoint is linked");
    } finally {
      await server.close();
    }
  });

  it("keeps an active meeting free of an archive badge and an empty archive section", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      assert.doesNotMatch(page.body, /data-tone="warning">Archived<\/span>/, "an active meeting has no archive badge");
      assert.ok(!headingsOf(page.body).includes("Archive"), "no empty archive section is rendered");
      assert.ok(!headingsOf(page.body).includes("Record management"), "an active meeting has no management section");
      assert.deepEqual(headingsOf(page.body), ["Notes", "Sources"]);
    } finally {
      await server.close();
    }
  });

  it("keeps the archive disclosure of an active task and item targeting its own record", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      for (const leaf of [
        { path: `/tasks/${seeded.taskId}`, archive: `/tasks/${seeded.taskId}/archive` },
        { path: `/items/${seeded.itemId}`, archive: `/items/${seeded.itemId}/archive` },
      ]) {
        const page = await send(server.origin, { path: leaf.path });
        const management = sectionOf(page.body, "Record management");
        assert.doesNotMatch(management, /class="archive-notice"/, `${leaf.path} shows no notice while active`);
        const disclosure = /<details class="archive-control">([\s\S]*?)<\/details>/.exec(management);
        assert.notEqual(disclosure, null, `${leaf.path} keeps its closed archive disclosure`);
        assert.match(disclosure![1], /<summary>Archive…<\/summary>/);
        const form = /<form\b([^>]*)>/.exec(disclosure![1]);
        assert.notEqual(form, null, "the disclosure carries the archive form");
        assert.equal(unescapeHtml(/\baction="([^"]*)"/.exec(form![1])![1]), leaf.archive, "the form targets its record");
        assert.equal(management.split("Restore").length - 1, 0, "an active record offers no Restore");
      }
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: scoped history rows", () => {
  it("keeps every record's title, detail href and edit href in its own row, including done and closed work", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const engagement = await send(server.origin, { path: `/engagements/${seeded.engagementId}` });
      assert.equal(engagement.status, 200);
      // The engagement-only task is an active row; the closed item is revealed
      // once the remembered Show closed choice is on.
      const engagementClosed = await engagementWith(
        server.origin,
        `/engagements/${seeded.engagementId}`,
        "devmesh_show_closed=1",
      );
      const engagementDone = await engagementWith(
        server.origin,
        `/engagements/${seeded.engagementId}`,
        "devmesh_show_done=1",
      );
      for (const record of [
        { href: `/tasks/${seeded.taskId}`, title: "Write <brief>", edit: `/tasks/${seeded.taskId}/edit`, body: engagement.body },
        { href: `/items/${seeded.itemId}`, title: "Chase the brief", edit: `/items/${seeded.itemId}/edit`, body: engagementClosed },
      ]) {
        const row = rowFor(record.body, record.href);
        assert.ok(row.includes(`href="${escapeHtml(record.href)}"`), `${record.href} is the row's detail link`);
        assert.ok(row.includes(escapeHtml(record.title)), `${record.href}'s row carries its title`);
        assert.ok(row.includes(`href="${escapeHtml(record.edit)}"`), `${record.href}'s row carries its edit link`);
      }
      // The project's own lists keep its own tasks, done or not, with their edit links.
      const project = await send(server.origin, { path: `/projects/${seeded.projectId}` });
      assert.equal(project.status, 200);
      const projectRow = rowFor(project.body, `/tasks/${seeded.taskId}`);
      assert.ok(projectRow.includes(`href="/tasks/${seeded.taskId}/edit"`), "the project task keeps its edit link");
      // The done task belongs to no project, so its own row lives on the
      // engagement page beside the engagement-only work, with its edit link.
      const doneRow = rowFor(engagementDone, `/tasks/${seeded.doneTaskId}`);
      assert.ok(doneRow.includes(escapeHtml("Sent the brief")), "the done task's row carries its title");
      assert.ok(doneRow.includes(`href="/tasks/${seeded.doneTaskId}/edit"`), "the done task keeps its edit link");
      assert.match(doneRow, /data-tone="success">Done<\/span>/, "the done task shows its done status");
      // A meeting history keeps its own detail and edit destinations.
      const kickoff = rowFor(engagement.body, `/meetings/${seeded.meetingId}`);
      assert.ok(kickoff.includes(`href="/meetings/${seeded.meetingId}/edit"`), "the meeting row keeps its edit link");
      assert.ok(kickoff.includes('<time datetime="2028-02-29">Tue 29 Feb 2028</time>'), "the row's date is semantic");
    } finally {
      await server.close();
    }
  });

  it("puts the scope's creation links in its panel headers, ahead of the rows they create", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const project = await send(server.origin, { path: `/projects/${seeded.projectId}` });
      assert.equal(project.status, 200);
      const record = readRecord(project.body);
      const work = record.section("Work");
      // One compact group in Work's header: the filled Add task, then the quiet
      // Add work item, each naming this project's own creation destination.
      assert.deepEqual(
        record.headerActions(work.element).map((action) => [action.label, action.href]),
        [
          ["Add task", `/projects/${seeded.projectId}/tasks/new`],
          ["Add work item", `/projects/${seeded.projectId}/items/new`],
        ],
        "Work groups its two scoped creation actions in that order",
      );
      assert.equal(record.linksTo(`/projects/${seeded.projectId}/tasks/new`).length, 1, "Add task appears once");
      assert.equal(record.linksTo(`/projects/${seeded.projectId}/items/new`).length, 1, "Add work item appears once");
      // The histories follow the actions: Tasks above Work items, each holding
      // only this project's own records, in the order they were stored.
      const access = await server.store.createItem({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        projectId: seeded.projectId,
        kind: "commitment",
        title: "Access",
        state: "open",
      });
      const signoff = await server.store.createItem({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        projectId: seeded.projectId,
        kind: "commitment",
        title: "Sign-off",
        state: "closed",
      });
      const withItems = readRecord((await send(server.origin, { path: `/projects/${seeded.projectId}` })).body);
      const workWithItems = withItems.section("Work");
      assert.deepEqual(
        withItems.groups(workWithItems.element).map((group) => group.title),
        ["Tasks", "Work items"],
        "the populated histories follow in order",
      );
      const tasks = withItems.group(workWithItems.element, "Tasks");
      assert.deepEqual(
        tasks.rows.map((row) => row.title),
        ["Write <brief>", "Draft the brief"],
        "Tasks holds only this project's own tasks, in stored order",
      );
      assert.equal(tasks.rows[0].detailHref, `/tasks/${seeded.taskId}`);
      assert.match(tasks.rows[0].editHref, /\/edit$/);
      // The open item is listed on arrival; the closed one is counted by its
      // switch and revealed on the remembered choice.
      const items = withItems.group(workWithItems.element, "Work items");
      assert.deepEqual(
        items.rows.map((row) => [row.title, row.detailHref]),
        [["Access", `/items/${access.id}`]],
        "the open item is listed in this project's own Work items",
      );
      const closedSwitch = readScopedHistorySwitch(withItems.page, items.element, "closed");
      assert.equal(closedSwitch.label, "Show closed 1", "the closed item is counted behind the switch");
      const revealed = readRecord(
        (await send(server.origin, { path: `/projects/${seeded.projectId}`, cookie: "devmesh_show_closed=1" })).body,
      );
      const revealedItems = revealed.group(revealed.section("Work").element, "Work items");
      assert.deepEqual(
        revealedItems.rows.map((row) => [row.title, row.detailHref]),
        [["Access", `/items/${access.id}`]],
        "the open item stays in the active list",
      );
      assert.deepEqual(
        revealed.revealedRows(revealedItems.element).map((row) => [row.title, row.detailHref]),
        [["Sign-off", `/items/${signoff.id}`]],
        "the revealed history holds the closed item alone",
      );
      const draftLink = record.page.withHref(`/tasks/${seeded.taskId}`)[0];
      const addTaskGroup = record.page
        .within(work.element, "data-header-actions")
        .find((element) => element.ancestors.every((ancestor) => ancestor.tag !== "section" || ancestor === work.element))!;
      assert.ok(record.order(addTaskGroup) < record.order(draftLink), "the header's actions precede the rows");
      // The Meetings header leads with Add meeting and keeps the scoped import
      // beside it, ahead of the dated history.
      const meetings = record.section("Meetings");
      assert.deepEqual(
        record.headerActions(meetings.element).map((action) => [action.label, action.href]),
        [
          ["Add meeting", `/projects/${seeded.projectId}/meetings/new`],
          ["Import transcript", `/projects/${seeded.projectId}/transcripts/import`],
        ],
        "the header groups the creation action ahead of the import",
      );
      assert.equal(meetings.rows.length, 1, "the dated history follows the header");
      const meetingLink = record.page.withHref(meetings.rows[0].detailHref)[0];
      const meetingGroup = record.page
        .within(meetings.element, "data-header-actions")
        .find((element) => element.ancestors.every((ancestor) => ancestor.tag !== "section" || ancestor === meetings.element))!;
      assert.ok(record.order(meetingGroup) < record.order(meetingLink), "the header's actions precede the dated meeting row");
      assert.equal(meetings.rows[0].detailHref, `/meetings/${meetings.rows[0].id}`);
      assert.match(meetings.rows[0].editHref, /\/edit$/);
      // With a meeting in scope, the engagement's own Meetings header leads with
      // Add meeting and its import destination, and its dated history follows.
      const withMeeting = readRecord((await send(server.origin, { path: `/engagements/${seeded.engagementId}` })).body);
      const history = withMeeting.section("Meetings");
      assert.deepEqual(
        withMeeting.headerActions(history.element).map((action) => [action.label, action.href]),
        [
          ["Add meeting", `/engagements/${seeded.engagementId}/meetings/new`],
          ["Import transcript", `/engagements/${seeded.engagementId}/transcripts/import`],
        ],
        "the header groups the creation action ahead of the import",
      );
      assert.equal(history.rows.length, 1, "the dated history follows the header");
      const headerGroup = withMeeting.page
        .within(history.element, "data-header-actions")
        .find((element) => element.ancestors.every((ancestor) => ancestor.tag !== "section" || ancestor === history.element))!;
      const historyLink = withMeeting.page.withHref(history.rows[0].detailHref)[0];
      assert.ok(
        withMeeting.order(headerGroup) < withMeeting.order(historyLink),
        "the header's actions precede the dated meeting row",
      );
      assert.equal(history.rows[0].detailHref, `/meetings/${history.rows[0].id}`);
      assert.match(history.rows[0].editHref, /\/edit$/);
    } finally {
      await server.close();
    }
  });

  it("names the missing records of an empty scoped list beside its header actions", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      // A fresh project has no work at all: the scope shows one compact line
      // beside its two header actions, and no empty subgroup headings.
      const empty = await server.store.createProject({
        engagementId: seeded.engagementId,
        name: "Nothing yet",
        status: "planned",
      });
      const page = await send(server.origin, { path: `/projects/${empty.id}` });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      const work = record.section("Work");
      assert.equal(visibleText(work.element).includes("No tasks or work items recorded yet."), true, "Work names its empty history");
      assert.deepEqual(work.rows, [], "an empty Work has no rows");
      // The header actions sit above the one empty sentence: the head, its
      // action group, then the quiet line, in that document order.
      assert.deepEqual(
        record.parts(work.element).map((part) => part.kind),
        ["head", "header-actions", "text"],
        "the header actions sit above the one empty sentence",
      );
      assert.equal(visibleText(record.parts(work.element).at(-1)!.element), "No tasks or work items recorded yet.");
      assert.deepEqual(record.groups(work.element), [], "an empty Work has no subgroup headings");
      assert.deepEqual(
        work.actions.map((action) => [action.label, action.href]),
        [
          ["Add task", `/projects/${empty.id}/tasks/new`],
          ["Add work item", `/projects/${empty.id}/items/new`],
        ],
        "the one Add task is this project's own",
      );
      const meetings = record.section("Meetings");
      assert.deepEqual(
        record.parts(meetings.element).map((part) => part.kind),
        ["head", "header-actions", "text"],
        "the empty meeting history keeps its header actions above its sentence",
      );
      assert.equal(visibleText(record.parts(meetings.element).at(-1)!.element), "No meetings recorded yet.");
      assert.ok(!page.body.includes("None yet."), "an empty work list never says None yet.");
      assert.equal(record.linksTo(`/projects/${empty.id}/tasks/new`).length, 1, "Add task appears once");
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: structured dates and one reference day per page", () => {
  it("reads the day once for the whole engagement page and marks exactly the +7 window", async () => {
    let reads = 0;
    // Every read answers the same day, so the assertions are about the count,
    // not about a shifting date. The read is counted by the installed system
    // clock (`onRead`), which is the one clock the page reads.
    const countingClock = (): Date => new Date(2028, 2, 1, 12, 0, 0);
    const server = await running({ now: countingClock, onRead: () => { reads += 1; } });
    try {
      const seeded = await seedWorkspace(server.store);
      const second = await server.store.createProject({
        engagementId: seeded.engagementId,
        name: "Second",
        status: "active",
      });
      // Dated tasks spread over two project lists, plus an undated one and the
      // done task, so the page has several groups to resolve.
      const cases = [
        { title: "Yesterday", dueDate: "2028-02-29", status: "open" as const, projectId: seeded.projectId },
        { title: "Today", dueDate: "2028-03-01", status: "open" as const, projectId: seeded.projectId },
        { title: "Day seven", dueDate: "2028-03-08", status: "open" as const, projectId: second.id },
        { title: "Day eight", dueDate: "2028-03-09", status: "open" as const, projectId: second.id },
        { title: "Undated", status: "open" as const, projectId: second.id },
      ];
      const created: Record<string, string> = {};
      for (const entry of cases) {
        const task = await server.store.createTask({
          clientId: seeded.clientId,
          engagementId: seeded.engagementId,
          projectId: entry.projectId,
          title: entry.title,
          status: entry.status,
          owner: "Sam",
          ...(entry.dueDate === undefined ? {} : { dueDate: entry.dueDate }),
        });
        created[entry.title] = task.id;
      }
      // An owner carrying date-shaped text must stay literal.
      const shaped = await server.store.createTask({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        projectId: seeded.projectId,
        title: "Owner shaped",
        status: "open",
        owner: "Pat 2028-03-15",
        dueDate: "2028-03-08",
      });
      reads = 0;
      const page = await send(server.origin, { path: `/engagements/${seeded.engagementId}` });
      assert.equal(page.status, 200);
      assert.equal(reads, 1, "the page reads its reference day exactly once");
      const row = (id: string): string => rowFor(page.body, `/tasks/${id}`);
      // The urgency is stated in words, so the row is read by that text rather
      // than by a class; a row without one shows no urgency word at all.
      const urgencyOf = (markup: string): string =>
        /data-fact="urgency">([^<]*)</.exec(markup)?.[1] ?? "";
      assert.equal(urgencyOf(row(created["Yesterday"])), "Overdue", "yesterday is overdue");
      assert.equal(urgencyOf(row(created["Today"])), "Due soon", "today is due soon");
      assert.equal(urgencyOf(row(created["Day seven"])), "Due soon", "day +7 is due soon");
      assert.equal(urgencyOf(row(created["Day eight"])), "", "day +8 needs no urgency");
      const pageDone = await engagementWith(server.origin, `/engagements/${seeded.engagementId}`, "devmesh_show_done=1");
      const doneRow = rowFor(pageDone, `/tasks/${seeded.doneTaskId}`);
      assert.equal(urgencyOf(doneRow), "", "a done task needs no urgency");
      assert.equal(urgencyOf(row(created["Undated"])), "", "an undated task needs no urgency");
      assert.doesNotMatch(row(created["Undated"]), /<time\b/, "an undated task carries no time element");
      // The shaped owner is literal text; only the stored due date is a `time`.
      const shapedRow = row(shaped.id);
      assert.ok(shapedRow.includes("Pat 2028-03-15"), "the owner text stays literal");
      assert.ok(!shapedRow.includes('<time datetime="2028-03-15"'), "the owner never becomes a time element");
      const times = [...shapedRow.matchAll(/<time datetime="([^"]*)">/g)].map((m) => m[1]);
      assert.deepEqual(times, ["2028-03-08"], "only the stored due date is a time element");
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: an engagement-only record and its editable round trip", () => {
  it("states No project once, links only its client and engagement, and quiet-lines a blank context", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const bare = await server.store.createTask({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Engagement only",
        status: "open",
        priority: "normal",
        owner: "",
        context: "",
      });
      const page = await send(server.origin, { path: `/tasks/${bare.id}` });
      assert.equal(page.status, 200);
      // The ancestry chain names the client and engagement, never a project.
      assert.deepEqual(
        locationLinks(page.body).map((entry) => entry.href),
        [`/clients/${seeded.clientId}`, `/engagements/${seeded.engagementId}`],
        "Location links the actual client and engagement, with no project",
      );
      assert.equal(factText(page.body, "Project"), "No project", "the facts state the missing project");
      assert.equal(page.body.split("No project").length - 1, 1, "No project appears once");
      // A blank context is one quiet sentence, with no heading of its own.
      assert.equal(page.body.split("No context recorded.").length - 1, 1);
      assert.ok(!headingsOf(page.body).includes("Context"), "no empty Context heading");
      const edit = anchorLabelled(summaryOf(page.body), "Edit task");
      assert.equal(edit.href, `/tasks/${bare.id}/edit`);
    } finally {
      await server.close();
    }
  });

  it("states No project once on an engagement-only meeting", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const meeting = await server.store.createMeeting({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Engagement only meeting",
        date: "2028-02-29",
        notes: "Talked.",
      });
      const page = await send(server.origin, { path: `/meetings/${meeting.id}` });
      assert.equal(page.status, 200);
      // Location names the actual client and engagement and no project.
      assert.deepEqual(
        locationLinks(page.body).map((entry) => entry.href),
        [`/clients/${seeded.clientId}`, `/engagements/${seeded.engagementId}`],
        "Location links the client and engagement with no project",
      );
      assert.equal(factText(page.body, "Project"), "No project", "the facts state the missing project");
      assert.equal(page.body.split("No project").length - 1, 1, "No project appears once");
      assert.equal(page.body.split("Talked.").length - 1, 1, "the stored notes appear once");
    } finally {
      await server.close();
    }
  });

  it("follows Edit task to the prefilled grouped form, saves through it and reads the value back", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const detail = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      const editHref = anchorLabelled(summaryOf(detail.body), "Edit task").href;
      const form = await send(server.origin, { path: editHref });
      assert.equal(form.status, 200);
      const action = /<form\b[^>]*\baction="([^"]*)"[^>]*>/i.exec(form.body);
      assert.notEqual(action, null, "the edit form names its action");
      assert.equal(unescapeHtml(action![1]), `/tasks/${seeded.taskId}/edit`);
      // The grouped form is prefilled from the stored record.
      const prefilled = /<textarea[^>]*name="context"[^>]*>([\s\S]*?)<\/textarea>/.exec(form.body);
      assert.notEqual(prefilled, null, "the form carries its context control");
      assert.equal(unescapeHtml(prefilled![1]).trim(), "Keep 2027-01-01");
      const saved = await send(server.origin, {
        method: "POST",
        path: `/tasks/${seeded.taskId}/edit`,
        form: {
          id: seeded.taskId,
          engagementId: seeded.engagementId,
          clientId: seeded.clientId,
          title: "Write <brief>",
          status: "waiting",
          priority: "high",
          owner: "Sam",
          dueDate: "2028-02-29",
          context: "Edited through the form",
          projectId: seeded.projectId,
        },
      });
      assert.equal(saved.status, 303, "a valid edit redirects");
      assert.equal(String(saved.headers["location"]), `/tasks/${seeded.taskId}`);
      const after = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      assert.equal(sectionText(after.body, "Context"), "Edited through the form");
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: the record summary and detail grid at both widths", () => {
  it("keeps a shrinkable facts track beside an auto-width Edit, and stacks panels in DOM order", () => {
    const summaryRule = [...UI_STYLE.matchAll(/\.summary\{([^}]*)\}/g)]
      .map((match) => match[1])
      .find((body) => body.includes("display:grid"));
    assert.notEqual(summaryRule, undefined, "the summary is a grid");
    assert.match(summaryRule!, /grid-template-columns:minmax\(0,1fr\) auto/);
    assert.match(summaryRule!, /align-items:start/);
    const editRule = /\.summary>\.action-secondary\{([^}]*)\}/.exec(UI_STYLE);
    assert.notEqual(editRule, null, "the summary's Edit action is styled");
    assert.match(editRule![1], /margin-top:var\(--space-0\)/, "its top margin is reset");
    const grid = /\.detail-grid,\.grid\{([^}]*)\}/.exec(UI_STYLE);
    assert.notEqual(grid, null, "the detail grid is styled");
    assert.match(grid![1], /grid-template-columns:minmax\(0,1fr\)/, "one track by default");
    assert.match(UI_STYLE, /@media \(min-width:901px\)\{\.detail-grid\{grid-template-columns:minmax\(0,2fr\) minmax\(0,1fr\);gap:var\(--space-6\)\}/);
    assert.match(UI_STYLE, /\.detail-grid\.detail-single\{grid-template-columns:minmax\(0,1fr\)\}/);
    // An editable row keeps a shrinkable content track beside its Edit action.
    assert.match(UI_STYLE, /\.row:has\(>\.row-content\)\{display:grid;grid-template-columns:minmax\(0,1fr\) auto/);
    assert.match(UI_STYLE, /\.row-content\{min-width:0;overflow-wrap:anywhere\}/);
    assert.match(UI_STYLE, /\.row>\.row-edit\{margin-top:var\(--space-0\);justify-self:end\}/);
  });

  it("marks a lone remaining panel detail-single and leaves two panels on two tracks", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      // A blank-notes meeting with no archive notice has one populated panel.
      const meeting = await server.store.createMeeting({
        clientId: seeded.clientId,
        engagementId: seeded.engagementId,
        title: "Blank notes",
        date: "2028-02-29",
        notes: "",
      });
      const page = await send(server.origin, { path: `/meetings/${meeting.id}` });
      assert.equal(page.status, 200);
      assert.match(page.body, /<div class="detail-grid[^"]*\bdetail-single\b[^"]*"/, "the lone panel spans the detail area");
      assert.equal(page.body.split('class="detail-grid').length - 1, 1, "one detail grid per page");
      // A populated task stacks its ordered sections at full width, each with its
      // usable composer and controls, and is never a lone-panel detail.
      const task = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      const taskRecord = readRecord(task.body);
      assert.deepEqual(taskRecord.sectionTitles(), ["Context", "Notes", "Record management"]);
      const notes = taskRecord.section("Notes");
      assert.ok(notes.text.includes("No notes yet."), "the empty log states its quiet sentence");
      const composer = taskRecord.page.within(notes.element, "data-form")[0];
      assert.ok(composer !== undefined, "the notes panel carries its composer form");
      assert.equal(attrOf(composer, "action"), `/tasks/${seeded.taskId}/notes`);
      assert.equal(attrOf(composer, "method").toLowerCase(), "post");
    } finally {
      await server.close();
    }
  });

  it("groups each served work and meeting row's content beside its own Edit link", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const engagement = await send(server.origin, { path: `/engagements/${seeded.engagementId}` });
      const taskRow = rowFor(engagement.body, `/tasks/${seeded.taskId}`);
      assert.match(taskRow, /data-row-content/, "the row marks its own content group");
      const edits = anchorsOf(taskRow).filter((anchor) => anchor.href.endsWith("/edit"));
      assert.deepEqual(
        edits.map((anchor) => anchor.href),
        [`/tasks/${seeded.taskId}/edit`],
        "the row keeps its own Edit destination beside the content",
      );
      assert.equal(edits[0].label, "Edit Write <brief>", "the pencil is named after its record");
      const meeting = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      assert.equal(anchorLabelled(summaryOf(meeting.body), "Edit meeting").href, `/meetings/${seeded.meetingId}/edit`);
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: a legacy row keeps its caller-supplied detail", () => {
  it("renders badge-carried typed fields beside an escaped detail and detail badges", () => {
    // A legacy caller forwards only an id, a title, badges and a detail, and
    // the badges are the ones `taskBadges` returns: the row reads the status,
    // owner and due date off that structured result while still showing the
    // caller's own escaped detail text and its own detail badges.
    const entries = [
      {
        id: "task-1",
        title: "<brief>",
        badges: Object.assign(["waiting", "high"], {
          status: "waiting",
          owner: "Sam 2028-03-15",
          dueDate: "2028-02-29",
        }),
        detail: "legacy <detail>",
        detailBadges: ["extra"],
      },
      {
        // A row carrying no structured metadata at all renders its badges and
        // its escaped detail exactly as before.
        id: "task-2",
        title: "Plain",
        badges: ["open", "low"],
        detail: "owner Old, due 2028-04-01",
      },
    ];
    const html = workList("/tasks", entries, { today: "2028-03-01" });
    assert.ok(html.includes('<li class="row">'), "rows are compact list items");
    assert.ok(html.includes("Sam 2028-03-15"), "the structured owner renders");
    assert.ok(html.includes("legacy &lt;detail&gt;"), "the caller's detail stays escaped and present");
    assert.ok(html.includes('<span class="badge">extra</span>'), "the caller's detail badges survive");
    assert.ok(html.includes("owner Old, due 2028-04-01"), "a row without typed fields keeps its detail");
    assert.ok(html.includes("data-tone=\"danger\">Overdue</span>"), "the stored due date drives the marker");
    // Every row's Edit anchor is a real GET link styled as a secondary action.
    const edits = [...html.matchAll(/<a href="([^"]*)" class="action-secondary row-edit ui-link"[^>]*>Edit<\/a>/g)];
    assert.deepEqual(edits.map((m) => m[1]), ["/tasks/task-1/edit", "/tasks/task-2/edit"]);
  });
});

describe("leaf record pages: one paragraph renderer for stored text", () => {
  it("escapes a stored free-text value and answers the shared blank placeholder", () => {
    // One paragraph renderer carries the stored text, escaped, and the same
    // blank-field placeholder; a caller never branches on emptiness itself.
    assert.equal(showParagraph("Keep 2027-01-01"), "<p>Keep 2027-01-01</p>");
    assert.equal(showParagraph("<notes>"), "<p>&lt;notes&gt;</p>");
    assert.equal(showParagraph(""), "<p><em>(none)</em></p>");
  });
});

describe("leaf record pages: a blank body keeps the one placeholder", () => {
  it("renders an empty task context, work-item context and meeting notes as one placeholder paragraph", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const client = await server.store.createClient({ name: "Blank" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Empty",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "No context",
        status: "open",
        priority: "normal",
        owner: "",
        context: "",
      });
      const item = await server.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        kind: "question",
        title: "No context either",
        context: "",
        state: "open",
      });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "No notes",
        date: "2028-02-29",
        notes: "",
      });
      // A blank stored body is one quiet sentence with no heading of its own:
      // no empty heading/placeholder pair, and no blank placeholder at all.
      for (const [path, sentence, heading] of [
        [`/tasks/${task.id}`, "No context recorded.", "Context"],
        [`/items/${item.id}`, "No context recorded.", "Context"],
        [`/meetings/${meeting.id}`, "No notes recorded.", "Notes"],
      ] as const) {
        const page = await send(server.origin, { path });
        assert.equal(page.status, 200, `${path} answers`);
        assert.equal(page.body.split(sentence).length - 1, 1, `${path} states the quiet sentence once`);
        assert.ok(!headingsOf(page.body).includes(heading), `${path} has no empty ${heading} heading`);
        // The blank value is not a placeholder pair anywhere in the details.
        const details = mainBody(page.body).split('<div class="detail-grid')[1] ?? "";
        assert.ok(!details.includes("(none)"), `${path} shows no blank placeholder below the summary`);
        // The quiet line sits before the remaining panels.
        assert.ok(
          mainBody(page.body).indexOf(`<p class="record-empty">${sentence}</p>`) <
            mainBody(page.body).indexOf('<div class="detail-grid'),
          `${path} puts the quiet line before its panels`,
        );
      }
    } finally {
      await server.close();
    }
  });
});

describe("leaf record pages: a client's task row read through its own fields", () => {
  it("finds Draft by its stored id inside Current tasks and reads its owner, date and edit", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Draft client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery", status: "active" });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft",
        owner: "Sam",
        dueDate: "2026-12-02",
        priority: "high",
        status: "open",
      });
      const reply = await send(server.origin, { path: `/clients/${client.id}` });
      assert.equal(reply.status, 200);
      const page = new ClientPage(reply.body);
      const current = page.section("current-tasks");
      assert.ok(current !== undefined, "Current tasks is a marked panel");
      const row = current.row(task.id);
      assert.ok(row !== undefined, "the task is found by its stored id inside Current tasks");
      assert.equal(row.title, "Draft");
      assert.equal(row.status, "Open");
      assert.equal(row.priority, "High");
      assert.equal(row.owner, "Sam");
      assert.equal(row.date, "Wed 2 Dec 2026");
      assert.equal(row.datetime, "2026-12-02");
      assert.equal(row.editHref, `/tasks/${task.id}/edit`);
      assert.equal(row.edit?.label, "Edit Draft");
      // The id lookup is scoped: a task id from another panel finds nothing.
      assert.equal(page.section("decisions")?.row(task.id), undefined);
      assert.equal(page.section("meetings")?.row(task.id), undefined);
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The record reader: the same pages read through their own markers
// ---------------------------------------------------------------------------

describe("record reader: the leaf pages read through test/record-page.ts", () => {
  it("D1: reads Draft, Waiting, High, Sam and the machine date 2026-12-02 with Edit task from the task summary", async () => {
    const server = await running({ now: () => new Date(2026, 11, 5, 12, 0, 0) });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft",
        status: "waiting",
        priority: "high",
        owner: "Sam",
        dueDate: "2026-12-02",
      });
      assert.equal(task.id, "task-1", "the first task is task-1");
      const page = await send(server.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Draft", "the served heading is the record's title");
      const facts = record.facts();
      assert.deepEqual(
        facts.map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Waiting"],
          ["Priority", "High"],
          ["Owner", "Sam"],
          ["Due date", "Wed 2 Dec 2026"],
          ["Client", "Northwind"],
          ["Engagement", "Retainer"],
          ["Project", "No project"],
          ["Attention", "Overdue"],
        ],
        "the summary states every fact with its own label",
      );
      // The task's linked parents sit in the summary above the attention
      // marker, and only the client and engagement are links: this task has no
      // project to link, so the same label carries the plain absence once.
      const summaryLinks = record.page
        .links(record.factsScope())
        .map((anchor) => [visibleText(anchor), anchor.href]);
      assert.deepEqual(summaryLinks, [
        ["Northwind", `/clients/${client.id}`],
        ["Retainer", `/engagements/${engagement.id}`],
      ]);
      assert.equal(record.fact("Project").text, "No project", "the projectless task states the absence once");
      assert.equal(
        record.page.descendants(record.factsScope()).filter((element) => element.tag === "a").length,
        2,
        "the projectless task links only its client and engagement",
      );
      assert.equal(record.fact("Due date").datetime, "2026-12-02", "the displayed date carries its machine value");
      assert.deepEqual(record.edit(), { label: "Edit task", href: "/tasks/task-1/edit" });
      assert.deepEqual(record.sectionTitles(), ["Notes", "Record management"], "the quiet context line is no panel");
      assert.deepEqual(record.empties(), ["No context recorded."], "the blank context is one quiet sentence");
      const quiet = record.page.having("data-record", "empty")[0];
      assert.ok(
        quiet !== undefined && record.order(quiet) < record.order(record.section("Notes").element),
        "the quiet context sentence precedes the Notes panel",
      );
      const management = record.management();
      assert.equal(management.noticePresent, false, "an active task shows no notice");
      assert.equal(management.archive?.action, "/tasks/task-1/archive", "the archive control targets its own record");
      assert.equal(management.archive?.method, "post");
      assert.equal(management.disclosure?.summary, "Archive…", "the archive control is a native disclosure");
      assert.deepEqual(record.ancestry(), [
        { label: "Northwind", href: `/clients/${client.id}` },
        { label: "Retainer", href: `/engagements/${engagement.id}` },
      ]);
    } finally {
      await server.close();
    }
  });

  it("D3: reads the archive notice and the Restore form posting to /items/item-1/unarchive", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      assert.equal(seeded.itemId, "item-1", "the first work item is item-1");
      await server.store.setArchived("item", "item-1", true);
      const page = await send(server.origin, { path: "/items/item-1" });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Chase the brief");
      const management = record.management();
      assert.equal(management.noticePresent, true, "the archived item carries a live notice");
      assert.match(management.notice, /This record is archived\./, "the notice says the record is archived");
      assert.match(management.notice, /carries its own archive flag/, "the notice says why");
      assert.ok(management.restore !== undefined, "the notice offers one Restore form");
      assert.equal(management.restore?.action, "/items/item-1/unarchive");
      assert.equal(management.restore?.method, "post");
      assert.equal(management.restore?.submitLabel, "Restore");
      assert.equal(management.forms.length, 1, "the panel carries the restore form alone");
      assert.equal(management.archive, undefined, "a directly archived item offers no archive disclosure");
      assert.deepEqual(management.ancestors, [], "a direct archive needs no ancestor link");
    } finally {
      await server.close();
    }
  });

  it("reads a meeting's sources, history rows and inherited archive guidance through the same reader", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/meetings/${seeded.meetingId}` });
      const record = readRecord(page.body);
      assert.equal(record.title(), "Kickoff");
      assert.deepEqual(record.fact("Date").text, "Tue 29 Feb 2028");
      assert.deepEqual(record.sectionTitles(), ["Notes", "Sources"]);
      const sources = record.section("Sources");
      assert.deepEqual(
        sources.actions.map((action) => [action.label, action.href]),
        [["Import transcript", `/meetings/${seeded.meetingId}/transcripts/import`]],
        "the one import action leads the sources",
      );
      assert.match(sources.text, /No transcript sources recorded yet\./);
      assert.equal(record.hasSection("Record management"), false, "an active meeting has none");

      // An inherited archive names its ancestor and offers no form.
      await server.store.setArchived("client", seeded.clientId, true);
      const archived = readRecord((await send(server.origin, { path: `/meetings/${seeded.meetingId}` })).body);
      assert.deepEqual(archived.sectionTitles(), ["Notes", "Record management", "Sources"]);
      const management = archived.management();
      assert.equal(management.noticePresent, true);
      assert.deepEqual(management.ancestors, [{ label: "Northwind", href: `/clients/${seeded.clientId}` }]);
      assert.deepEqual(management.forms, [], "inherited guidance carries no direct archive form");
      assert.equal(management.restore, undefined);
      assert.equal(management.disclosure, undefined);
    } finally {
      await server.close();
    }
  });
});

describe("record reader: the acceptance items for the extended record pages", () => {
  it("D1: follows the record header's Edit task to its form and reads Draft in the title control", async () => {
    const server = await running({ now: () => new Date(2026, 11, 5, 12, 0, 0) });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft",
        status: "waiting",
        priority: "high",
        owner: "Sam",
      });
      assert.equal(task.id, "task-1", "the first task is task-1");
      const page = await send(server.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Draft", "the header names the record");
      assert.deepEqual(
        record.facts().map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Waiting"],
          ["Priority", "High"],
          ["Owner", "Sam"],
          ["Due date", "(none)"],
          ["Client", "Northwind"],
          ["Engagement", "Retainer"],
          ["Project", "No project"],
        ],
        "the header states the status, priority, owner and placement",
      );
      assert.deepEqual(record.edit(), { label: "Edit task", href: "/tasks/task-1/edit" });
      const form = await send(server.origin, { path: record.edit().href });
      assert.equal(form.status, 200, "the header's edit link serves the form");
      assert.equal(readForm(form.body).value("title"), "Draft", "the form carries the stored title");
    } finally {
      await server.close();
    }
  });

  it("D3: reads the meeting date, Edit meeting, its Notes and notes.txt's three destinations", async () => {
    const server = await running({ now: () => new Date(2026, 11, 5, 12, 0, 0) });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff",
        date: "2026-11-05",
        notes: "Agreed Friday",
      });
      assert.equal(meeting.id, "meeting-1", "the first meeting is meeting-1");
      const imported = await transcriptService(server.store).importTranscript(
        { kind: "file", bytes: new TextEncoder().encode("Agreed Friday."), filename: "notes.txt" },
        { meetingId: meeting.id },
      );
      const transcript = imported.transcript;
      const page = await send(server.origin, { path: "/meetings/meeting-1" });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.equal(record.title(), "Kickoff");
      assert.equal(record.fact("Date").text, "Thu 5 Nov 2026", "the header states the meeting date");
      assert.equal(record.fact("Date").datetime, "2026-11-05", "with its machine value");
      assert.deepEqual(record.edit(), { label: "Edit meeting", href: "/meetings/meeting-1/edit" });
      assert.equal(record.section("Notes").text.replace(/^Notes\s*/, ""), "Agreed Friday", "Notes carries the stored note");
      const sources = record.section("Sources");
      assert.ok(
        sources.actions.some(
          (action) =>
            action.label === "Import transcript" &&
            action.href === `/meetings/${meeting.id}/transcripts/import`,
        ),
        "the section keeps its own import action",
      );
      // The row for notes.txt carries its three read destinations, each of
      // which serves; the three share one source's base and differ only by
      // their view, so they are that source's own, not a neighbour's.
      const source = record.sourceNamed("notes.txt");
      assert.equal(source.formatLabel, "Plain text", "the row reads the format in words");
      const views = [source.original, source.text, source.passages];
      assert.deepEqual(
        views.map((href) => href.slice(href.lastIndexOf("/") + 1)),
        ["original", "text", "passages"],
        "the three views are the original, the extracted text and the passages",
      );
      assert.equal(new Set(views.map((href) => href.slice(0, href.lastIndexOf("/")))).size, 1, "all three name one source");
      assert.ok(views[0].includes(`/meetings/`), "the destinations are the meeting's own routes");
      for (const href of views) {
        // The href the page renders is the destination; the origin prefix is
        // the shell's own, so the route itself is what is served here.
        const route = href.startsWith(server.origin) ? href.slice(server.origin.length) : href;
        assert.match(route, /^\/meetings\/[^/]+\/transcripts\/[^/]+\/sources\/[^/]+\/(original|text|passages)$/);
        const served = await send(server.origin, { path: route });
        assert.equal(served.status, 200, `${route} is readable`);
      }
      assert.equal(transcript.sources.length, 1, "the import committed one source");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The task's linked parent hierarchy in its own summary
// ---------------------------------------------------------------------------

/**
 * Seed the two acceptance tasks in one workspace: `task-1` titled `Draft` under
 * `client-1` / `engagement-1` / `project-1`, all named `Northwind Advisory`, so
 * every level of that chain repeats the same name and the summary numbers all
 * three; then `task-2` titled `Follow up` under `client-2` named `Harbor`, an
 * intervening engagement of its own distinct name, and `engagement-3` named
 * `Delivery`, with no project at all.
 */
async function seedLinkedNames(store: Store): Promise<{
  readonly client1: string;
  readonly engagement1: string;
  readonly project1: string;
  readonly client2: string;
  readonly engagement3: string;
}> {
  const client1 = await store.createClient({ name: "Northwind Advisory" });
  const engagement1 = await store.createEngagement({
    clientId: client1.id,
    name: "Northwind Advisory",
    status: "active",
  });
  const project1 = await store.createProject({
    engagementId: engagement1.id,
    name: "Northwind Advisory",
    status: "active",
  });
  const draft = await store.createTask({
    clientId: client1.id,
    engagementId: engagement1.id,
    projectId: project1.id,
    title: "Draft",
    status: "waiting",
    priority: "high",
    owner: "Sam",
  });
  assert.equal(draft.id, "task-1", "the first task is task-1");
  const client2 = await store.createClient({ name: "Harbor" });
  // An intervening engagement of its own name keeps the two engagements apart:
  // the second client's engagement is the third stored, and nothing in its own
  // chain repeats a name, so its links keep the plain stored words.
  await store.createEngagement({
    clientId: client2.id,
    name: "Discovery",
    status: "active",
  });
  const engagement3 = await store.createEngagement({
    clientId: client2.id,
    name: "Delivery",
    status: "active",
  });
  const followUp = await store.createTask({
    clientId: client2.id,
    engagementId: engagement3.id,
    title: "Follow up",
    status: "open",
    priority: "normal",
    owner: "Sam",
  });
  assert.equal(followUp.id, "task-2", "the projectless follow-up is task-2");
  return {
    client1: client1.id,
    engagement1: engagement1.id,
    project1: project1.id,
    client2: client2.id,
    engagement3: engagement3.id,
  };
}

describe("task summary: the linked client, engagement and project facts", () => {
  it("D1 and D2: states the ordered parent links, qualifies a repeated chain, links a projectless absence and edits each task", async () => {
    const server = await running({ now: () => new Date(2026, 11, 5, 12, 0, 0) });
    try {
      const seeded = await seedLinkedNames(server.store);
      assert.equal(seeded.client1, "client-1", "the first client is client-1");
      assert.equal(seeded.engagement1, "engagement-1", "the first engagement is engagement-1");
      assert.equal(seeded.project1, "project-1", "the first project is project-1");
      assert.equal(seeded.client2, "client-2", "the second client is client-2");
      assert.equal(seeded.engagement3, "engagement-3", "the delivery engagement is engagement-3");

      // D1: every level of the chain repeats one stored name, so the summary's
      // three facts sit in order after Due date, each linking its own record
      // with the qualified label that distinguishes the level.
      const draftPage = await send(server.origin, { path: "/tasks/task-1" });
      assert.equal(draftPage.status, 200);
      const draft = readRecord(draftPage.body);
      assert.deepEqual(
        draft.facts().map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Waiting"],
          ["Priority", "High"],
          ["Owner", "Sam"],
          ["Due date", "(none)"],
          ["Client", "Northwind Advisory (Client #1)"],
          ["Engagement", "Northwind Advisory (Engagement #1)"],
          ["Project", "Northwind Advisory (Project #1)"],
        ],
        "the task's own summary states its placement in that order after the due date",
      );
      assert.deepEqual(
        draft.page.links(draft.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Northwind Advisory (Client #1)", "/clients/client-1"],
          ["Northwind Advisory (Engagement #1)", "/engagements/engagement-1"],
          ["Northwind Advisory (Project #1)", "/projects/project-1"],
        ],
        "each parent fact links its own encoded detail destination",
      );
      assert.deepEqual(draft.edit(), { label: "Edit task", href: "/tasks/task-1/edit" });
      // The links the header shows reach the records they name.
      for (const [label, href] of [
        ["Client", "/clients/client-1"],
        ["Engagement", "/engagements/engagement-1"],
        ["Project", "/projects/project-1"],
      ] as const) {
        const target = await send(server.origin, { path: href });
        assert.equal(target.status, 200, `${label} ${href} answers`);
        assert.equal(readRecord(target.body).title(), "Northwind Advisory", `${label} is the record linked`);
      }
      // Location keeps its own copy of the same chain, in both presentations:
      // the desktop masthead outside the Menu and the phone Menu's own row.
      for (const where of ["masthead", "menu"] as const) {
        assert.deepEqual(
          draft.shell.ancestry(where).map((entry) => entry.href),
          ["/clients/client-1", "/engagements/engagement-1", "/projects/project-1"],
          `the ${where} Location links the task's actual chain`,
        );
        assert.equal(
          draft.shell.location(where).find((entry) => entry.current === "page")?.label,
          "Tasks",
          `the ${where} Location marks the Tasks section current`,
        );
      }
      const draftForm = await send(server.origin, { path: draft.edit().href });
      assert.equal(draftForm.status, 200);
      assert.equal(readForm(draftForm.body).value("title"), "Draft", "Edit task opens Draft's own form");

      // D2: a projectless task keeps the plain stored names for the two links
      // it has and states the missing project exactly once.
      const followPage = await send(server.origin, { path: "/tasks/task-2" });
      assert.equal(followPage.status, 200);
      const follow = readRecord(followPage.body);
      assert.deepEqual(
        follow.facts().map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Open"],
          ["Priority", "Normal"],
          ["Owner", "Sam"],
          ["Due date", "(none)"],
          ["Client", "Harbor"],
          ["Engagement", "Delivery"],
          ["Project", "No project"],
        ],
        "the projectless summary keeps plain names and one plain absence",
      );
      assert.deepEqual(
        follow.page.links(follow.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Harbor", "/clients/client-2"],
          ["Delivery", "/engagements/engagement-3"],
        ],
        "the projectless task links only its client and engagement",
      );
      assert.equal(followPage.body.split("No project").length - 1, 1, "No project appears once on the page");
      assert.deepEqual(follow.edit(), { label: "Edit task", href: "/tasks/task-2/edit" });
      const followForm = await send(server.origin, { path: follow.edit().href });
      assert.equal(followForm.status, 200, "Edit task serves the follow-up's form");
      assert.equal(readForm(followForm.body).value("title"), "Follow up", "the form carries the stored title");
    } finally {
      await server.close();
    }
  });

  it("qualifies only on a repeated name in a visible family, never on an archived namesake or a distinct chain", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      // The seeded chain (Northwind / Retainer / Rollout) shares no stored name
      // and no family duplicates it, so its plain names stay untouched.
      const plain = readRecord((await send(server.origin, { path: `/tasks/${seeded.taskId}` })).body);
      assert.deepEqual(
        plain.page.links(plain.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Northwind", `/clients/${seeded.clientId}`],
          ["Retainer", `/engagements/${seeded.engagementId}`],
          ["Rollout", `/projects/${seeded.projectId}`],
        ],
        "a distinct chain keeps the plain stored names",
      );

      // A second visible client named exactly Northwind repeats the seeded
      // client's name in its family, so both colliding clients qualify and
      // one ambiguous level numbers the whole chain it belongs to, each level
      // with its own family, record id and stored name.
      const namesake = await server.store.createClient({ name: "Northwind" });
      const sameName = await server.store.createEngagement({
        clientId: namesake.id,
        name: "Separate",
        status: "active",
      });
      const qualified = await server.store.createTask({
        clientId: namesake.id,
        engagementId: sameName.id,
        title: "Same named client",
        status: "open",
      });
      const qualifiedPage = readRecord((await send(server.origin, { path: `/tasks/${qualified.id}` })).body);
      assert.deepEqual(
        qualifiedPage.page.links(qualifiedPage.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          [`Northwind (Client #${namesake.id.split("-")[1]})`, `/clients/${namesake.id}`],
          [`Separate (Engagement #${sameName.id.split("-")[1]})`, `/engagements/${sameName.id}`],
        ],
        "a visible namesake makes the whole chain ambiguous, numbered with each level's own id",
      );
      const seededAgain = readRecord((await send(server.origin, { path: `/tasks/${seeded.taskId}` })).body);
      assert.deepEqual(
        seededAgain.page.links(seededAgain.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          [`Northwind (Client #${seeded.clientId.split("-")[1]})`, `/clients/${seeded.clientId}`],
          [`Retainer (Engagement #${seeded.engagementId.split("-")[1]})`, `/engagements/${seeded.engagementId}`],
          [`Rollout (Project #${seeded.projectId.split("-")[1]})`, `/projects/${seeded.projectId}`],
        ],
        "the other colliding chain numbers too, with its own record ids",
      );

      // An effectively archived namesake is not visible, so it never causes
      // qualification: archiving the duplicate returns the chain to plain
      // stored names, and the archived task still renders its own links.
      await server.store.setArchived("client", namesake.id, true);
      const archivedNamesake = readRecord(
        (await send(server.origin, { path: `/tasks/${qualified.id}` })).body,
      );
      assert.deepEqual(
        archivedNamesake.page.links(archivedNamesake.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Northwind", `/clients/${namesake.id}`],
          ["Separate", `/engagements/${sameName.id}`],
        ],
        "an archived namesake never qualifies a visible chain",
      );

      // A directly opened archived task keeps its actual ancestry: the same
      // links, never qualified by a chain that repeats nothing, with its
      // Restore still offered and its placement still stated.
      await server.store.setArchived("task", seeded.taskId, true);
      const archived = readRecord((await send(server.origin, { path: `/tasks/${seeded.taskId}` })).body);
      assert.deepEqual(
        archived.page.links(archived.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Northwind", `/clients/${seeded.clientId}`],
          ["Retainer", `/engagements/${seeded.engagementId}`],
          ["Rollout", `/projects/${seeded.projectId}`],
        ],
        "a directly opened archived task keeps its actual links",
      );
      assert.equal(archived.management().noticePresent, true, "an archived task keeps its notice");
      assert.ok(archived.management().restore !== undefined, "and its one Restore");
    } finally {
      await server.close();
    }
  });

  it("qualifies a directly archived task whose parent names repeat and escapes hostile parent text once", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const client = await server.store.createClient({ name: "Acme <Ltd>" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Acme <Ltd>",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Acme <Ltd>",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Hostile",
        status: "open",
      });
      await server.store.setArchived("task", task.id, true);
      const page = await send(server.origin, { path: `/tasks/${task.id}` });
      assert.equal(page.status, 200, "an archived task stays reachable");
      const record = readRecord(page.body);
      // The repeated name qualifies every actual parent, and each stored
      // name's angle brackets arrive as text, never as markup.
      assert.deepEqual(
        record.page.links(record.factsScope()).map((anchor) => [visibleText(anchor), anchor.href]),
        [
          ["Acme <Ltd> (Client #1)", `/clients/${client.id}`],
          ["Acme <Ltd> (Engagement #1)", `/engagements/${engagement.id}`],
          ["Acme <Ltd> (Project #1)", `/projects/${project.id}`],
        ],
        "a repeated chain numbers its actual parents, escaped as text",
      );
      assert.ok(!page.body.includes("<Ltd>"), "the parent name's angle brackets never become markup");
      assert.ok(
        page.body.includes("Acme &lt;Ltd&gt; (Client #1)"),
        "the qualified label reaches the document escaped once",
      );
      assert.equal(record.management().noticePresent, true, "the archived task keeps its notice");
    } finally {
      await server.close();
    }
  });

  it("keeps a single qualified chain out of its plain sibling and preserves every detail section", async () => {
    const server = await running({ now: fixedClock() });
    try {
      const seeded = await seedWorkspace(server.store);
      const page = await send(server.origin, { path: `/tasks/${seeded.taskId}` });
      const record = readRecord(page.body);
      // The summary's three new facts sit above the detail panels and never
      // displace the record's own sections or its one Edit action.
      assert.deepEqual(record.sectionTitles(), ["Context", "Notes", "Record management"]);
      assert.equal(record.edit().label, "Edit task");
      assert.ok(
        record.order(record.factsScope()) < record.order(record.section("Context").element),
        "the summary precedes the detail panels",
      );
      assert.ok(
        record.order(record.section("Notes").element) <
          record.order(record.section("Record management").element),
        "Notes sits before Record management",
      );
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The task detail header: the task list's own stored-status title symbol
// ---------------------------------------------------------------------------

describe("leaf record pages: the task detail header's stored-status title symbol", () => {
  it("D1 and D2: draws the task list's status symbol beside the title and follows the stored status across all four values", async () => {
    const server = await running({ now: () => new Date(2026, 11, 18, 12) });
    try {
      const client = await server.store.createClient({ name: "Northwind" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        status: "open",
        priority: "normal",
        owner: "Sam",
        dueDate: "2026-12-16",
      });
      assert.equal(task.id, "task-1", "the first task is task-1");

      // The four stored statuses, each with the written word a person reads and
      // the explicit name of the title symbol the page draws beside the title.
      const expected = [
        { status: "open" as const, word: "Open", glyph: "circle", tone: "neutral" },
        { status: "in_progress" as const, word: "In progress", glyph: "circle-half", tone: "info" },
        { status: "waiting" as const, word: "Waiting", glyph: "pause", tone: "warning" },
        { status: "done" as const, word: "Done", glyph: "circle-check", tone: "success" },
      ];

      // D1: the stored open task with its due date before the reference day.
      const first = await send(server.origin, { path: "/tasks/task-1" });
      assert.equal(first.status, 200);
      const firstRecord = readRecord(first.body);
      assert.equal(firstRecord.title(), "Draft the quarterly plan", "the served heading names the task");
      assert.deepEqual(
        firstRecord.facts().map((fact) => [fact.label, fact.text]),
        [
          ["Status", "Open"],
          ["Priority", "Normal"],
          ["Owner", "Sam"],
          ["Due date", "Wed 16 Dec 2026"],
          ["Client", "Northwind"],
          ["Engagement", "Retainer"],
          ["Project", "No project"],
          ["Attention", "Overdue"],
        ],
        "the header states Status Open and Attention Overdue beside the stored fields",
      );
      assert.equal(firstRecord.fact("Due date").datetime, "2026-12-16", "the due date keeps its machine value");
      assert.equal(firstRecord.fact("Attention").text, "Overdue", "the due date is overdue at the fixed day");

      for (const step of expected) {
        const saved = await server.store.updateTask(task.id, { status: step.status });
        assert.equal(saved.status, step.status, `the store accepts the ${step.status} status`);
        const page = await send(server.origin, { path: "/tasks/task-1" });
        assert.equal(page.status, 200);
        const record = readRecord(page.body);
        assert.equal(record.title(), "Draft the quarterly plan", `${step.status}: the heading keeps the stored title`);
        // The header states the stored status word with its semantic tone, and
        // the due date and Attention fact stay independent of that selection.
        const statusFact = record.fact("Status");
        assert.equal(statusFact.text, step.word, `${step.status}: the header words the stored status`);
        const factBadges = record.page
          .descendants(record.factsScope())
          .filter((element) => attrOf(element, "data-tone") !== "")
          .map((element) => [visibleText(element), attrOf(element, "data-tone")]);
        assert.deepEqual(
          step.status === "open" ? factBadges : factBadges.filter(([label]) => label !== "Overdue"),
          step.status === "open" ? [[step.word, step.tone], ["Overdue", "danger"]] : [[step.word, step.tone]],
          `${step.status}: the status badge carries its word with its tone`,
        );
        assert.equal(record.fact("Due date").text, "Wed 16 Dec 2026", `${step.status}: the due date is unchanged`);
        assert.equal(record.fact("Due date").datetime, "2026-12-16", `${step.status}: the machine due date is unchanged`);
        // The title carries exactly one leading symbol, and a reading names it.
        assert.equal(glyphIn(record.summary()), step.glyph, `${step.status}: the header draws the ${step.glyph} symbol`);
        const leading = headerLeadingGraphics(record);
        assert.equal(leading.length, 1, `${step.status}: the title carries one leading symbol`);
        assert.ok(
          record.order(leading[0]) < record.order(record.heading()),
          `${step.status}: the sole title symbol sits before the heading`,
        );
        // The symbol is decorative and unfocusable, and stays out of the edit action.
        assert.equal(attrOf(leading[0], "aria-hidden"), "true", `${step.status}: the symbol is hidden from assistive technology`);
        const drawn = record.page
          .descendants(leading[0])
          .find((element) => element.tag === "svg");
        assert.notEqual(drawn, undefined, `${step.status}: the symbol draws one SVG`);
        assert.equal(attrOf(drawn, "aria-hidden"), "true", `${step.status}: the drawn SVG is decorative`);
        assert.equal(attrOf(drawn, "focusable"), "false", `${step.status}: the drawn SVG never takes focus`);
        assert.equal(
          record.page
            .descendants(leading[0])
            .filter((element) => ["a", "button", "input", "select", "textarea", "summary"].includes(element.tag)).length,
          0,
          `${step.status}: the symbol contains no interactive element`,
        );
        assert.deepEqual(record.edit(), { label: "Edit task", href: "/tasks/task-1/edit" }, `${step.status}: the Edit action is unchanged`);
        // A done task carries no Attention fact at all; an unfinished one still
        // marks the date before the reference day overdue.
        if (step.status === "done") {
          assert.equal(record.hasFact("Attention"), false, "a done task carries no overdue attention");
        } else {
          assert.equal(record.fact("Attention").text, "Overdue", `${step.status}: an unfinished task marks its overdue date`);
        }
      }
      // The overdue Open case never shows the generic checked Tasks family icon.
      await server.store.updateTask(task.id, { status: "open" });
      const reopened = readRecord((await send(server.origin, { path: "/tasks/task-1" })).body);
      assert.equal(glyphIn(reopened.summary()), "circle", "the open task keeps the hollow circle");
      assert.notEqual(glyphIn(reopened.summary()), "circle-check", "the open task never shows the checked done symbol");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The task header symbol as the browser paints it: both widths, both themes
// ---------------------------------------------------------------------------

/** One reading of the record header's leading title symbol as the browser paints it. */
interface HeaderSymbolReading {
  readonly found: boolean;
  readonly visible: boolean;
  readonly icon: string;
  readonly ariaHidden: string;
  readonly interactive: boolean;
  readonly tileBox: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | null;
  readonly tileBackground: string;
  readonly tileColour: string;
  readonly headingText: string;
  readonly headingBox: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly firstLine: { readonly left: number; readonly top: number; readonly bottom: number } | null;
  readonly svgBox: { readonly width: number; readonly height: number } | null;
  readonly svgHidden: boolean;
  readonly svgFocusable: string;
  readonly shapes: readonly HeaderShape[];
  readonly pointNames: readonly string[];
}

interface HeaderShape {
  readonly fill: string;
  readonly stroke: string;
  readonly fillPainted: boolean;
  readonly strokePainted: boolean;
  readonly fills: Readonly<Record<string, boolean>>;
  readonly strokes: Readonly<Record<string, boolean>>;
}

/**
 * Read the marked record header's one leading title symbol: its tile bounds and
 * paint, the heading it sits beside, the visible first line of that heading, and
 * the painted fill and stroke geometry of the SVG the symbol draws, sampled at
 * points where the four stored statuses differ.
 */
async function readHeaderSymbol(view: BrowserPage, where: string): Promise<HeaderSymbolReading> {
  const reading = await view.evaluate(() => {
    const shown = (el: Element | null): boolean => {
      if (el === null) return false;
      // A hidden subtree paints nothing: no box and no visibility at all.
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const css = getComputedStyle(node);
        if (css.display === "none" || css.visibility === "hidden") return false;
      }
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const header = document.querySelector("[data-record-header]");
    if (header === null) throw new Error("the page draws a marked record header");
    const heading = header.querySelector("h1");
    if (heading === null) throw new Error("the record header carries the one heading");
    const candidates = Array.from(header.querySelectorAll("[data-icon]")).filter(
      (node) => node.querySelector("svg") !== null,
    );
    const symbol = candidates[0] ?? null;
    // A symbol counts only when it sits before the heading in document order.
    const before = symbol !== null &&
      symbol.compareDocumentPosition(heading) === Node.DOCUMENT_POSITION_FOLLOWING;
    const leading = before ? symbol : null;
    const svg = leading?.querySelector("svg") ?? null;
    const tileBox = leading?.getBoundingClientRect() ?? null;
    const headingBox = heading.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(heading);
    const lines = Array.from(range.getClientRects()).filter((one) => one.width > 0 && one.height > 0);
    const firstLine = lines.length === 0
      ? null
      : lines.reduce((best, one) => (one.top < best.top ? one : best), lines[0]);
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
    const box = svg instanceof SVGSVGElement && svg.viewBox.baseVal.width > 0 ? svg.viewBox.baseVal : null;
    const shapes = svg === null
      ? []
      : Array.from(svg.querySelectorAll("circle,path,rect,line,polyline,polygon")).map((shape) => {
          const css = getComputedStyle(shape);
          const geometry = shape as SVGGeometryElement;
          const point = (name: keyof typeof points): SVGPoint => {
            const xy = points[name];
            const created = svg.createSVGPoint();
            created.x = box === null ? xy[0] : box.x + (xy[0] / 24) * box.width;
            created.y = box === null ? xy[1] : box.y + (xy[1] / 24) * box.height;
            return created;
          };
          const painted = (value: string): boolean =>
            value !== "none" && value !== "transparent" && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(value);
          const fillPainted = painted(css.fill);
          const strokePainted = painted(css.stroke) && (Number.parseFloat(css.strokeWidth) || 0) > 0;
          const fills: Record<string, boolean> = {};
          const strokes: Record<string, boolean> = {};
          for (const name of Object.keys(points) as (keyof typeof points)[]) {
            if (fillPainted) fills[name] = geometry.isPointInFill(point(name));
            if (strokePainted) strokes[name] = geometry.isPointInStroke(point(name));
          }
          return { fill: css.fill, stroke: css.stroke, fillPainted, strokePainted, fills, strokes };
        });
    const tileStyle = leading === null ? null : getComputedStyle(leading);
    const svgBox = svg === null ? null : svg.getBoundingClientRect();
    return {
      found: leading !== null,
      visible: leading !== null && shown(leading),
      icon: leading?.getAttribute("data-icon") ?? "",
      ariaHidden: leading?.getAttribute("aria-hidden") ?? "",
      interactive:
        leading !== null &&
        (leading.matches("a,button,input,select,textarea,summary,[tabindex],[role=button],[role=link]") ||
          leading.querySelector("a,button,input,select,textarea,summary,[tabindex]") !== null),
      tileBox: tileBox === null
        ? null
        : { left: tileBox.left, top: tileBox.top, width: tileBox.width, height: tileBox.height },
      tileBackground: tileStyle?.backgroundColor ?? "",
      tileColour: tileStyle?.color ?? "",
      headingText: (heading.textContent ?? "").replace(/\s+/g, " ").trim(),
      headingBox: { left: headingBox.left, top: headingBox.top, width: headingBox.width, height: headingBox.height },
      firstLine: firstLine === null ? null : { left: firstLine.left, top: firstLine.top, bottom: firstLine.bottom },
      svgBox: svgBox === null ? null : { width: svgBox.width, height: svgBox.height },
      svgHidden: svg?.getAttribute("aria-hidden") === "true",
      svgFocusable: svg?.getAttribute("focusable") ?? "",
      shapes,
      pointNames: Object.keys(points),
    };
  });
  assert.equal(reading.found, true, `${where}: the header draws one leading title symbol`);
  return reading;
}

describe("leaf record pages: the task header status symbol at both widths and both themes", () => {
  it("D3: draws the hollow Open circle beside the title, then the filled Done disk with a checked tick in the same place", async () => {
    const server = await running({ now: () => new Date(2026, 11, 18, 12) });
    try {
      const client = await server.store.createClient({ name: "Northwind Advisory" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Draft the quarterly plan",
        status: "open",
        priority: "normal",
        owner: "Sam Rivera",
        dueDate: "2026-12-16",
      });
      assert.equal(task.id, "task-1", "the first task is task-1");

      // The two statuses the header symbol is observed in, at both widths and in
      // both colour schemes, against the real served `/tasks/task-1` page.
      type State = { readonly status: "open" | "done"; readonly icon: string; readonly word: string };
      const states: readonly State[] = [
        { status: "open", icon: "circle", word: "Open" },
        { status: "done", icon: "circle-check", word: "Done" },
      ];
      const widths = [1366, 390] as const;
      const themes: readonly Theme[] = ["light", "dark"];
      const readings = new Map<string, HeaderSymbolReading>();

      for (const theme of themes) {
        for (const width of widths) {
          for (const state of states) {
            const where = `${width}px ${theme} ${state.status}`;
            await server.store.updateTask(task.id, { status: state.status });
            const reading = await browserFixture.withPage(
              { origin: server.origin, path: "/tasks/task-1" },
              { width, theme },
              async (view: BrowserPage) => await readHeaderSymbol(view, where),
            );
            readings.set(where, reading);
          }
        }
      }

      for (const theme of themes) {
        for (const width of widths) {
          const open = readings.get(`${width}px ${theme} open`)!;
          const done = readings.get(`${width}px ${theme} done`)!;
          const at = `${width}px ${theme}`;

          // Both states show the one leading decorative symbol beside the record
          // title, hidden from assistive technology, drawn as an unfocusable SVG
          // with nonzero bounds, and never interactive.
          for (const [state, reading, label] of [
            ["Open", open, "circle"],
            ["Done", done, "circle-check"],
          ] as const) {
            assert.equal(reading.icon, label, `${at} ${state}: the title symbol is the ${label} one`);
            assert.equal(reading.visible, true, `${at} ${state}: the symbol is visibly rendered`);
            assert.equal(reading.ariaHidden, "true", `${at} ${state}: the symbol is decorative`);
            assert.equal(reading.interactive, false, `${at} ${state}: the symbol takes no focus or interaction`);
            assert.equal(reading.svgHidden, true, `${at} ${state}: the drawn SVG is hidden from assistive technology`);
            assert.equal(reading.svgFocusable, "false", `${at} ${state}: the drawn SVG is never focusable`);
            assert.equal(reading.headingText, "Draft the quarterly plan", `${at} ${state}: the heading keeps the stored title`);
            assert.ok(
              reading.svgBox !== null && reading.svgBox.width > 0 && reading.svgBox.height > 0,
              `${at} ${state}: the symbol draws with nonzero bounds`,
            );
            // The symbol sits beside the title on its first line, before it,
            // with the heading's own ink and no overlap.
            assert.ok(reading.tileBox !== null, `${at} ${state}: the symbol has a rendered tile`);
            // The symbol occupies the header's own leading slot: it sits left of
            // the heading block, in the same row of the header's grid, and never
            // over the title it names.
            assert.ok(
              reading.tileBox!.left + reading.tileBox!.width <= reading.headingBox.left + 0.5,
              `${at} ${state}: the symbol sits in the header slot left of the title`,
            );
            assert.ok(
              reading.tileBox!.top < reading.headingBox.top + reading.headingBox.height / 2 &&
                reading.tileBox!.top + reading.tileBox!.height > reading.headingBox.top - 0.5,
              `${at} ${state}: the symbol opens the same header block as its title`,
            );
            assert.ok(
              reading.firstLine !== null && reading.firstLine.left >= reading.headingBox.left - 0.5,
              `${at} ${state}: the title has a visible first line`,
            );
            // The tile is painted in the theme's own inks, so the symbol reads
            // in both themes, and it never borrows a neighbouring surface.
            assert.equal(isPaintedColor(reading.tileBackground), true, `${at} ${state}: the symbol tile is painted`);
            assert.equal(isPaintedColor(reading.tileColour), true, `${at} ${state}: the symbol ink is painted`);
          }

          // The same position and footprint for Open and Done: swapping the
          // stored status never moves the title symbol beside its title.
          for (const key of ["left", "top", "width", "height"] as const) {
            assert.ok(
              Math.abs(open.tileBox![key] - done.tileBox![key]) <= 0.5,
              `${at}: the ${key} of the title symbol is unchanged between Open and Done (${open.tileBox![key]} vs ${done.tileBox![key]})`,
            );
          }
          assert.ok(
            Math.abs(open.headingBox.left - done.headingBox.left) <= 0.5 &&
              Math.abs(open.headingBox.top - done.headingBox.top) <= 0.5,
            `${at}: the heading stays put when the stored status changes`,
          );

          // Geometry: the Open symbol is a hollow ring, the Done symbol a filled
          // disk with a distinguishable checkmark stroked across it.
          const pointNames = open.pointNames;
          const anyFill = (reading: HeaderSymbolReading, name: string): boolean =>
            reading.shapes.some((one) => one.fillPainted && one.fills[name] === true);
          const anyStroke = (reading: HeaderSymbolReading, name: string): boolean =>
            reading.shapes.some((one) => one.strokePainted && one.strokes[name] === true);

          assert.equal(anyStroke(open, "ringTop"), true, `${at}: the Open symbol outlines a ring`);
          assert.equal(anyFill(open, "centre"), false, `${at}: the Open symbol is a hollow circle`);
          assert.equal(anyFill(open, "diskTop"), false, `${at}: the Open symbol draws no filled disk`);
          assert.equal(anyStroke(open, "barA") || anyStroke(open, "barB"), false, `${at}: the Open symbol draws no pause bars`);
          assert.equal(
            open.shapes.some((one) => one.strokePainted && (one.strokes.tickStart === true || one.strokes.tickTip === true)),
            false,
            `${at}: the Open symbol carries no tick`,
          );

          assert.equal(anyFill(done, "centre"), true, `${at}: the Done symbol fills its disk`);
          assert.equal(
            anyFill(done, "leftMid") && anyFill(done, "rightMid") && anyFill(done, "diskTop"),
            true,
            `${at}: the Done disk is filled across`,
          );
          const tickStrokes = done.shapes.filter(
            (one) => one.strokePainted && (one.strokes.tickStart === true || one.strokes.tickTip === true),
          );
          assert.ok(
            tickStrokes.some((one) => one.strokes.tickStart === true && one.strokes.tickTip === true),
            `${at}: the Done symbol strokes a checkmark across the disk`,
          );
          // The checkmark is distinguishable from its own disk: a different ink
          // at a visible contrast, never the same paint on both.
          const diskFill = done.shapes.find((one) => one.fillPainted && one.fills.centre === true)?.fill ?? "";
          const tickStroke = tickStrokes[0]?.stroke ?? "";
          assert.equal(isPaintedColor(diskFill), true, `${at}: the Done disk is painted`);
          assert.equal(isPaintedColor(tickStroke), true, `${at}: the Done tick is painted`);
          assert.equal(sameComputedColor(tickStroke, diskFill), false, `${at}: the Done tick contrasts with its disk by colour`);
          assert.ok(
            computedContrast(tickStroke, diskFill) >= 3,
            `${at}: the Done tick ${tickStroke} reads against its disk ${diskFill} (${computedContrast(tickStroke, diskFill).toFixed(2)})`,
          );
          // Every painted shape reads at 3:1 or better against the surface it is
          // drawn on: the symbol's own tile, or a painted fill beneath it.
          for (const reading of [open, done]) {
            for (const [index, shape] of reading.shapes.entries()) {
              const behind = (() => {
                for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
                  const under = reading.shapes[earlier]!;
                  const name = pointNames.find(
                    (key) => shape.fillPainted ? shape.fills[key] === true : shape.strokes[key] === true,
                  );
                  if (name !== undefined && under.fillPainted && under.fills[name] === true) return under.fill;
                }
                return reading.tileBackground;
              })();
              if (shape.fillPainted) {
                assert.equal(isPaintedColor(shape.fill), true, `${at}: the title symbol fills opaquely`);
                assert.ok(
                  computedContrast(shape.fill, behind) >= 3,
                  `${at}: the fill ${shape.fill} contrasts with ${behind} (${computedContrast(shape.fill, behind).toFixed(2)})`,
                );
              }
              if (shape.strokePainted) {
                assert.equal(isPaintedColor(shape.stroke), true, `${at}: the title symbol strokes opaquely`);
                assert.ok(
                  computedContrast(shape.stroke, behind) >= 3,
                  `${at}: the stroke ${shape.stroke} contrasts with ${behind} (${computedContrast(shape.stroke, behind).toFixed(2)})`,
                );
              }
            }
          }
        }
      }

      // The tone pairs are scoped to the header's own symbol: the neutral Open
      // tile and the success Done tile are told apart in both themes, so the
      // stored status is stated by the tile the title symbol sits in.
      for (const theme of themes) {
        for (const width of widths) {
          const open = readings.get(`${width}px ${theme} open`)!;
          const done = readings.get(`${width}px ${theme} done`)!;
          assert.equal(
            sameComputedColor(open.tileBackground, done.tileBackground),
            false,
            `${width}px ${theme}: the Open and Done tiles take different theme pairs`,
          );
          assert.equal(
            sameComputedColor(open.tileColour, done.tileColour),
            false,
            `${width}px ${theme}: the Open and Done symbols take different theme inks`,
          );
        }
      }
      // The resolved theme tokens the header symbol borrows are the shared
      // stylesheet's own: the Done disk and tick read each other in both themes.
      await browserFixture.withPage(
        { origin: server.origin, path: "/tasks/task-1" },
        { width: 1366, theme: "light" },
        async (view: BrowserPage) => {
          const tokens = await computedTokens(view, ["--surface", "--success-text", "--muted", "--surface-muted"]);
          for (const name of ["--surface", "--success-text", "--muted", "--surface-muted"] as const) {
            assert.ok(
              isPaintedColor(tokens.colors[name] ?? ""),
              `the theme resolves ${name} to a painted colour`,
            );
          }
        },
      );
    } finally {
      await server.close();
    }
  });
});
