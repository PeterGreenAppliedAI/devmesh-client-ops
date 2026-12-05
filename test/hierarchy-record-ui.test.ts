/**
 * The hierarchy pages read as the operator reads them: over ordinary loopback
 * HTTP, from the pages the application registers itself.
 *
 * Every assertion is made against the rendered document, never against a
 * helper's internals: the Clients collection is one leading `Add client`
 * followed by visible clients (or the exact empty sentence), and each detail
 * page opens on its `.summary` and then shows its own direct sections in order.
 * Creation paths are checked by following the links each list renders, so a
 * list whose action points at the wrong scope fails here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { statusBadge } from "../src/ui-values.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hierarchy-record-ui-"));
  roots.push(dir);
  return dir;
}

/** A clock pinned at midday on 2028-03-01, so no time zone shifts the day. */
function fixedClock(): () => Date {
  return () => new Date(2028, 2, 1, 12, 0, 0);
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

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** Send one request over loopback HTTP with the canonical Host header. */
function send(base: string, path: string, form?: Record<string, string>): Promise<Reply> {
  const url = new URL(base);
  const method = form === undefined ? "GET" : "POST";
  const body = form === undefined ? "" : new URLSearchParams(form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false },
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
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The markup of `main`, without the shell's chrome. */
function mainBody(document: string): string {
  const start = document.indexOf('<main id="main">');
  assert.ok(start >= 0, "the page renders the main landmark");
  const end = document.indexOf("</main>", start);
  return document.slice(start + '<main id="main">'.length, end < 0 ? undefined : end);
}

/**
 * The markup of one section of `main`. A direct section runs from its own
 * `section.section` boundary to the next one; a nested section runs from its
 * `h2` to the next heading or to the end of the section that encloses it, so a
 * group is inspected without the groups or sections that follow it.
 */
function sectionOf(document: string, title: string): string {
  const body = mainBody(document);
  const direct = `<section class="section"><h2>${escapeHtml(title)}</h2>`;
  const directStart = body.indexOf(direct);
  if (directStart >= 0) {
    const rest = body.slice(directStart + direct.length);
    const next = rest.indexOf('<section class="section">');
    return next < 0 ? rest : rest.slice(0, next);
  }
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = body.indexOf(heading);
  assert.ok(start >= 0, `the page renders a ${title} section`);
  const rest = body.slice(start + heading.length);
  const boundaries = [rest.indexOf("<h2>"), rest.indexOf("</section>")].filter(
    (index) => index >= 0,
  );
  const end = boundaries.length === 0 ? -1 : Math.min(...boundaries);
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * The markup of the one `.summary` element of `main`, from its own opening tag
 * to its closing tag, so a test checks that element itself rather than a slice
 * that happens to run to the next `</div>`.
 */
function summaryOf(fragment: string): string {
  const start = fragment.indexOf('<div class="summary">');
  assert.ok(start >= 0, "the page renders a summary");
  const end = fragment.indexOf("</div>", start);
  assert.ok(end > start, "the summary element is closed");
  return fragment.slice(start, end + "</div>".length);
}

/** The direct `h2` headings of `main`, in order: one per top-level section. */
function sectionHeadings(document: string): readonly string[] {
  return [...mainBody(document).matchAll(/<section class="section"><h2>([\s\S]*?)<\/h2>/g)].map(
    (match) => unescapeHtml(match[1]),
  );
}

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

interface Anchor {
  readonly href: string;
  readonly label: string;
}

/** Every anchor of a fragment, in order. */
function anchorsOf(fragment: string): readonly Anchor[] {
  return [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => ({
    href: unescapeHtml(/\bhref="([^"]*)"/.exec(match[1])![1]),
    label: unescapeHtml(match[2].replace(/<[^>]*>/g, "")),
  }));
}

/** The one anchor labelled exactly `label`, with its destination. */
function anchorLabelled(fragment: string, label: string): Anchor {
  const found = anchorsOf(fragment).filter((anchor) => anchor.label === label);
  assert.equal(found.length, 1, `exactly one ${label} anchor`);
  return found[0];
}

/** One `li.row` list entry of a compact list, from its opening tag to its close. */
function rowFor(fragment: string, href: string): string {
  const rows = [...fragment.matchAll(/<li class="row">([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  const found = rows.filter((row) => row.includes(`href="${href}"`));
  assert.equal(found.length, 1, `exactly one row linking ${href}`);
  return found[0];
}

/** Start one server with the application's own routes. */
async function running(): Promise<{ readonly origin: string; readonly store: Store; close(): Promise<void> }> {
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

interface Seeded {
  readonly client: { readonly id: string; readonly name: string };
  readonly other: { readonly id: string };
  readonly e1: { readonly id: string; readonly name: string };
  readonly e2: { readonly id: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly onlyTask: { readonly id: string };
  readonly projectTask: { readonly id: string };
  readonly siblingTask: { readonly id: string };
}

/**
 * Client A with engagements E1 and E2, project P under E1, an engagement-only
 * task, a P task and a sibling client's task.
 */
async function seed(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Acme" });
  const other = await store.createClient({ name: "Sibling" });
  const e1 = await store.createEngagement({ clientId: client.id, name: "Discovery", status: "active" });
  const e2 = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  const otherEngagement = await store.createEngagement({ clientId: other.id, name: "Elsewhere" });
  const project = await store.createProject({ engagementId: e1.id, name: "Prototype" });
  const onlyTask = await store.createTask({
    clientId: client.id,
    engagementId: e1.id,
    title: "Engagement-only task",
    status: "open",
  });
  const projectTask = await store.createTask({
    clientId: client.id,
    engagementId: e1.id,
    projectId: project.id,
    title: "P task",
    status: "open",
  });
  const siblingTask = await store.createTask({
    clientId: other.id,
    engagementId: otherEngagement.id,
    title: "Sibling task",
    status: "open",
  });
  return { client, other, e1, e2, project, onlyTask, projectTask, siblingTask };
}

describe("hierarchy: the Clients collection", () => {
  it("leads with one Add client and links exactly the visible clients", async () => {
    const server = await running();
    try {
      // Zero clients: one Clients heading, one Add client, the exact sentence.
      const empty = await send(server.origin, "/clients");
      assert.equal(empty.status, 200);
      const headings = [...empty.body.matchAll(/<h1>([\s\S]*?)<\/h1>/g)];
      assert.equal(headings.length, 1, "one h1");
      assert.equal(unescapeHtml(headings[0][1]), "Clients");
      const emptyMain = mainBody(empty.body);
      assert.equal(anchorsOf(emptyMain).filter((a) => a.label === "Add client").length, 1);
      assert.equal(anchorLabelled(emptyMain, "Add client").href, "/clients/new");
      assert.ok(emptyMain.indexOf("Add client") < emptyMain.indexOf("No clients in this workspace yet."));
      assert.match(emptyMain, /No clients in this workspace yet\./);

      const seeded = await seed(server.store);
      const listed = await send(server.origin, "/clients");
      const main = mainBody(listed.body);
      assert.equal(anchorsOf(main).filter((a) => a.label === "Add client").length, 1);
      // Exactly the visible clients, in stored order.
      const clientLinks = anchorsOf(main).filter((a) => a.href.startsWith("/clients/") && a.href !== "/clients/new");
      assert.deepEqual(clientLinks.map((a) => a.href), [
        `/clients/${seeded.client.id}`,
        `/clients/${seeded.other.id}`,
      ]);

      // An archived client leaves the collection but keeps its own page.
      await server.store.setArchived("client", seeded.other.id, true);
      const after = await send(server.origin, "/clients");
      const remaining = anchorsOf(mainBody(after.body)).filter(
        (a) => a.href.startsWith("/clients/") && a.href !== "/clients/new",
      );
      assert.deepEqual(remaining.map((a) => a.href), [`/clients/${seeded.client.id}`]);
      assert.equal((await send(server.origin, `/clients/${seeded.other.id}`)).status, 200);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: summaries and direct sections", () => {
  it("opens each detail page on its summary and then its own sections in order", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const client = await send(server.origin, `/clients/${s.client.id}`);
      const clientMain = mainBody(client.body);
      // The shell owns the one h1, and the summary is the first element below it.
      assert.equal(anchorLabelled(clientMain, "Edit client").href, `/clients/${s.client.id}/edit`);
      assert.ok(
        clientMain.indexOf('<div class="summary">') < clientMain.indexOf('<section class="section">'),
        "the summary comes before every detail section",
      );
      const summary = summaryOf(clientMain);
      // The summary opens with an escaped Name fact of its own, then the
      // shared badge, the linked parents and the record's one Edit action.
      assert.match(
        summary,
        new RegExp(`<dt>Name</dt><dd>${escapeHtml(s.client.name)}</dd>`),
        "the summary names the client",
      );
      assert.ok(summary.includes(statusBadge("active")), "the summary carries the Active badge");
      assert.equal(anchorLabelled(summary, "Edit client").href, `/clients/${s.client.id}/edit`);
      assert.equal(anchorsOf(summary).filter((a) => a.label === "Edit client").length, 1);
      assert.match(
        summary,
        new RegExp(`${escapeHtml("2 visible engagements")}`),
        "the summary names the visible engagement count",
      );
      assert.match(summary, new RegExp(`href="/clients/${s.client.id}/kanban"`));
      assert.deepEqual(sectionHeadings(client.body), ["Overview", "Engagements", "Work", "Meetings"]);

      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const engagementSummary = summaryOf(mainBody(engagement.body));
      assert.match(engagementSummary, new RegExp(`<dt>Name</dt><dd>${escapeHtml(s.e1.name)}</dd>`));
      assert.ok(engagementSummary.includes(statusBadge("active")));
      assert.equal(anchorLabelled(engagementSummary, "Edit engagement").href, `/engagements/${s.e1.id}/edit`);
      assert.equal(anchorsOf(engagementSummary).filter((a) => a.label === "Edit engagement").length, 1);
      assert.match(engagementSummary, new RegExp(`href="/clients/${s.client.id}" class="ui-link">${escapeHtml(s.client.name)}</a>`));
      assert.match(engagementSummary, new RegExp(`${escapeHtml("1 visible project")}`));
      assert.deepEqual(sectionHeadings(engagement.body), ["Overview", "Projects", "Work", "Meetings"]);

      const project = await send(server.origin, `/projects/${s.project.id}`);
      const projectSummary = summaryOf(mainBody(project.body));
      assert.match(projectSummary, new RegExp(`<dt>Name</dt><dd>${escapeHtml(s.project.name)}</dd>`));
      assert.ok(projectSummary.includes(statusBadge("planned")));
      assert.equal(anchorLabelled(projectSummary, "Edit project").href, `/projects/${s.project.id}/edit`);
      assert.equal(anchorsOf(projectSummary).filter((a) => a.label === "Edit project").length, 1);
      assert.match(projectSummary, new RegExp(`href="/clients/${s.client.id}"`));
      assert.match(projectSummary, new RegExp(`href="/engagements/${s.e1.id}"`));
      assert.deepEqual(sectionHeadings(project.body), ["Overview", "Work", "Meetings"]);

      // The summary is the first element of main and the shell heading is the
      // only h1 above it.
      for (const [page, edit] of [
        [client, "Edit client"],
        [engagement, "Edit engagement"],
        [project, "Edit project"],
      ] as const) {
        // The summary immediately follows the shell heading.
        assert.match(mainBody(page.body).trimStart(), /^<h1>[\s\S]*?<\/h1>\s*<div class="summary">/);
        assert.ok(mainBody(page.body).indexOf('<div class="summary">') < mainBody(page.body).indexOf('<section class="section">'));
        assert.equal((page.body.match(/<h1>/g) ?? []).length, 1);
        assert.equal(anchorsOf(mainBody(page.body)).filter((a) => a.label === edit).length, 1);
      }

      // No section uses its own action's literal label as a heading.
      for (const page of [client, engagement, project]) {
        for (const heading of sectionHeadings(page.body)) {
          assert.ok(!["Add client", "Add engagement", "Add project", "Add task", "Add work item", "Add meeting"].includes(heading), heading);
        }
      }
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: client-scoped work and creation paths", () => {
  it("lists exactly the client's current tasks and follows its Add task to the client chooser", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/clients/${s.client.id}`);
      const current = sectionOf(page.body, "Current tasks");
      // The engagement-only task and the P task, each exactly once; never the
      // sibling client's task.
      for (const task of [s.onlyTask, s.projectTask]) {
        assert.equal(current.split(`href="/tasks/${task.id}"`).length - 1, 1, task.id);
      }
      assert.ok(!current.includes(`href="/tasks/${s.siblingTask.id}"`));
      assert.ok(!page.body.includes("Sibling task"));
      // Its Add task is the client-restricted chooser.
      assert.equal(anchorLabelled(current, "Add task").href, `/new/task?client=${s.client.id}`);
      assert.ok(current.indexOf("Add task") < current.indexOf('<li class="row">'));

      // Following it offers exactly this client's engagements.
      const chooser = await send(server.origin, anchorLabelled(current, "Add task").href);
      assert.equal(chooser.status, 200);
      const choices = anchorsOf(mainBody(chooser.body)).filter((a) => a.label.includes("—"));
      assert.deepEqual(
        choices.map((a) => a.href).sort(),
        [`/engagements/${s.e1.id}/tasks/new`, `/engagements/${s.e2.id}/tasks/new`].sort(),
      );
      assert.ok(!mainBody(chooser.body).includes(s.other.id));

      // Every client work subgroup and Meetings has its own client-scoped action.
      for (const [title, expected] of [
        ["Current tasks", `/new/task?client=${s.client.id}`],
        ["Open blockers", `/new/work-item?client=${s.client.id}`],
        ["Open questions", `/new/work-item?client=${s.client.id}`],
        ["Decisions", `/new/work-item?client=${s.client.id}`],
      ] as const) {
        const section = sectionOf(page.body, title);
        const adds = anchorsOf(section).filter((a) => a.label.startsWith("Add "));
        assert.equal(adds.length, 1, title);
        assert.equal(adds[0].href, expected, title);
      }
      const meetings = sectionOf(page.body, "Meetings");
      assert.equal(anchorLabelled(meetings, "Add meeting").href, `/new/meeting?client=${s.client.id}`);
      const meetingChooser = await send(server.origin, anchorLabelled(meetings, "Add meeting").href);
      assert.deepEqual(
        anchorsOf(mainBody(meetingChooser.body))
          .filter((a) => a.label.includes("—"))
          .map((a) => a.href)
          .sort(),
        [`/engagements/${s.e1.id}/meetings/new`, `/engagements/${s.e2.id}/meetings/new`].sort(),
      );

      // The client's project choices are exactly E1 and E2's new-project forms.
      const projects = sectionOf(page.body, "Projects");
      assert.deepEqual(
        anchorsOf(projects)
          .filter((a) => a.label.startsWith("Add project"))
          .map((a) => a.href)
          .sort(),
        [`/engagements/${s.e1.id}/projects/new`, `/engagements/${s.e2.id}/projects/new`].sort(),
      );
      // Each choice keeps its engagement name and its scoped URL and takes the
      // shared secondary treatment; the page keeps one filled action, its Edit.
      assert.deepEqual(
        anchorsOf(projects)
          .filter((a) => a.href.endsWith("/projects/new"))
          .map((a) => [a.label, a.href]),
        [
          ["Add project to Discovery", `/engagements/${s.e1.id}/projects/new`],
          ["Add project to Delivery", `/engagements/${s.e2.id}/projects/new`],
        ],
      );
      assert.equal(anchorsOf(projects)[0].href, `/engagements/${s.e1.id}/projects/new`);
      assert.equal((projects.match(/<a href="\/engagements\/[^"]*" class="action-secondary ui-link"/g) ?? []).length, 2);
      // A record summary's Edit is the shared secondary action, so a detail
      // page carries no filled primary slot of its own.
      assert.equal((page.body.match(/class="action-primary[^"]*"/g) ?? []).length, 0);
    } finally {
      await server.close();
    }
  });

  it("follows the scoped creation links of an engagement and a project", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const page = await send(server.origin, `/engagements/${s.e1.id}`);

      // The engagement-only task appears once in the unassigned list and the P
      // task once in P's own list.
      const unassigned = sectionOf(page.body, "Tasks without a project");
      const projectTasks = sectionOf(page.body, "Project Prototype");
      assert.equal(page.body.split(`href="/tasks/${s.onlyTask.id}"`).length - 1, 1);
      assert.equal(page.body.split(`href="/tasks/${s.projectTask.id}"`).length - 1, 1);
      assert.ok(unassigned.includes(`href="/tasks/${s.onlyTask.id}"`));
      assert.ok(!unassigned.includes(`href="/tasks/${s.projectTask.id}"`));
      assert.ok(projectTasks.includes(`href="/tasks/${s.projectTask.id}"`));
      assert.ok(!projectTasks.includes(`href="/tasks/${s.onlyTask.id}"`));

      // Each scoped list's first Add link names the exact scope.
      assert.equal(anchorLabelled(unassigned, "Add task").href, `/engagements/${s.e1.id}/tasks/new`);
      const unassignedItems = sectionOf(page.body, "Work items without a project");
      assert.equal(anchorLabelled(unassignedItems, "Add work item").href, `/engagements/${s.e1.id}/items/new`);
      assert.equal(anchorLabelled(sectionOf(page.body, "Projects"), "Add project").href, `/engagements/${s.e1.id}/projects/new`);
      assert.equal(anchorLabelled(sectionOf(page.body, "Meeting history"), "Add meeting").href, `/engagements/${s.e1.id}/meetings/new`);
      // The project's task form keeps the project preselected.
      assert.equal(anchorLabelled(projectTasks, "Add task").href, `/projects/${s.project.id}/tasks/new`);
      const projectTaskForm = await send(server.origin, `/projects/${s.project.id}/tasks/new`);
      assert.equal(projectTaskForm.status, 200);
      assert.match(projectTaskForm.body, new RegExp(`<option value="${s.project.id}"[^>]*selected`));

      const projectPage = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(anchorLabelled(sectionOf(projectPage.body, "Tasks"), "Add task").href, `/projects/${s.project.id}/tasks/new`);
      assert.equal(anchorLabelled(sectionOf(projectPage.body, "Work items"), "Add work item").href, `/projects/${s.project.id}/items/new`);
      assert.equal(anchorLabelled(sectionOf(projectPage.body, "Meeting history"), "Add meeting").href, `/projects/${s.project.id}/meetings/new`);
      assert.equal(anchorLabelled(sectionOf(projectPage.body, "Meeting history"), "Import transcript").href, `/projects/${s.project.id}/transcripts/import`);
    } finally {
      await server.close();
    }
  });

  it("sends an empty client's lists to its own new-engagement prerequisite", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Fresh" });
      const page = await send(server.origin, `/clients/${client.id}`);
      const engagements = sectionOf(page.body, "Engagements");
      assert.match(engagements, /No engagements yet\./);
      assert.equal(
        anchorsOf(engagements).filter((a) => a.label === "Add engagement")[0].href,
        `/clients/${client.id}/engagements/new`,
      );
      const projects = sectionOf(page.body, "Projects");
      assert.match(projects, /No projects yet\./);
      assert.match(projects, /Add an engagement before adding projects\./);
      // The scoped action comes first, then the prerequisite explanation, then
      // the list's own empty sentence, and it is the page's secondary action.
      assert.equal(anchorsOf(projects)[0].label, "Add engagement");
      assert.ok(projects.indexOf("Add engagement") < projects.indexOf("Add an engagement before adding projects."));
      assert.ok(projects.indexOf("Add an engagement before adding projects.") < projects.indexOf("No projects yet."));
      assert.equal((projects.match(/<a href="\/clients\/[^"]*" class="action-secondary ui-link"/g) ?? []).length, 1);
      // A record summary's Edit is the shared secondary action, so a detail
      // page carries no filled primary slot of its own.
      assert.equal((page.body.match(/class="action-primary[^"]*"/g) ?? []).length, 0);
      assert.ok(
        anchorsOf(projects).some(
          (anchor) =>
            anchor.label === "Add engagement" && anchor.href === `/clients/${client.id}/engagements/new`,
        ),
        "the empty project list names the client's new-engagement form",
      );

      // The task, item and meeting choosers offer that same client prerequisite.
      for (const [path, label] of [
        [`/new/task?client=${client.id}`, "Add an engagement for Fresh"],
        [`/new/work-item?client=${client.id}`, "Add an engagement for Fresh"],
        [`/new/meeting?client=${client.id}`, "Add an engagement for Fresh"],
      ] as const) {
        const chooser = await send(server.origin, path);
        assert.equal(chooser.status, 200, path);
        assert.match(chooser.body, /Add an engagement before adding work\./);
        assert.equal(anchorLabelled(mainBody(chooser.body), label).href, `/clients/${client.id}/engagements/new`, path);
      }
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: human counts, dates and status badges", () => {
  it("words each scope's tally number-first, with singular and zero forms", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Second open task",
        status: "open",
      });
      await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        projectId: s.project.id,
        title: "Progress task",
        status: "in_progress",
      });
      await server.store.createItem({
        clientId: s.client.id,
        engagementId: s.e1.id,
        projectId: s.project.id,
        kind: "blocker",
        title: "Open blocker",
        state: "open",
      });

      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const overview = sectionOf(engagement.body, "Overview");
      assert.match(overview, /<li>3 open tasks<\/li>/);
      assert.match(overview, /<li>1 task in progress<\/li>/);
      assert.match(overview, /<li>0 waiting tasks<\/li>/);
      assert.match(overview, /1 open work item/);
      // The metrics carry no creation action.
      assert.equal(anchorsOf(overview).filter((a) => a.label.startsWith("Add ")).length, 0);

      // The project's own totals are independent of the engagement's.
      const project = await send(server.origin, `/projects/${s.project.id}`);
      const projectOverview = sectionOf(project.body, "Overview");
      assert.match(projectOverview, /<li>1 open task<\/li>/);
      assert.match(projectOverview, /<li>1 task in progress<\/li>/);
      assert.match(projectOverview, /1 open work item/);

      // A sibling engagement's tally is its own, all zero and each shown.
      const empty = await server.store.createEngagement({ clientId: s.client.id, name: "Bare" });
      const bare = await send(server.origin, `/engagements/${empty.id}`);
      const bareOverview = sectionOf(bare.body, "Overview");
      assert.match(bareOverview, /<li>0 open tasks<\/li>/);
      assert.match(bareOverview, /<li>0 tasks in progress<\/li>/);
      assert.match(bareOverview, /<li>0 waiting tasks<\/li>/);
      assert.match(bareOverview, /<li>0 done tasks<\/li>/);
      assert.match(bareOverview, /0 open work items/);
    } finally {
      await server.close();
    }
  });

  it("shows the identical on-hold badge and readable dates", async () => {
    const server = await running();
    const restore = withSystemClock(fixedClock());
    try {
      const s = await seed(server.store);
      await server.store.updateEngagement(s.e1.id, { status: "on_hold" });
      await server.store.updateProject(s.project.id, { status: "on_hold" });
      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      const project = await send(server.origin, `/projects/${s.project.id}`);
      const badge = statusBadge("on_hold");
      assert.ok(mainBody(engagement.body).includes(badge), "the engagement summary and list use the shared badge");
      assert.ok(mainBody(project.body).includes(badge), "the project summary and list use the shared badge");
      assert.ok(!engagement.body.includes("on_hold\">"), "no raw stored token is shown as text");

      // An actual due date renders as a readable `time`, and a date-shaped owner
      // stays plain text beside it.
      const dated = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Dated task",
        owner: "2028-04-01",
        dueDate: "2028-03-08",
      });
      const soon = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Soon task",
        dueDate: "2028-03-08",
      });
      const later = await server.store.createTask({
        clientId: s.client.id,
        engagementId: s.e1.id,
        title: "Later task",
        dueDate: "2028-03-09",
      });
      const page = await send(server.origin, `/clients/${s.client.id}`);
      const row = rowFor(sectionOf(page.body, "Current tasks"), `/tasks/${dated.id}`);
      assert.ok(row.includes(`<time datetime="2028-03-08">Wed 8 Mar 2028</time>`));
      assert.ok(!row.includes("<time datetime=\"2028-04-01\">"), "a date-shaped owner stays text");
      assert.ok(row.includes("2028-04-01"), "the owner is shown as text");
      // +7 is Due soon; +8 is unmarked.
      assert.match(rowFor(sectionOf(page.body, "Current tasks"), `/tasks/${soon.id}`), /Due soon/);
      assert.ok(!rowFor(sectionOf(page.body, "Current tasks"), `/tasks/${later.id}`).includes("Due soon"));
    } finally {
      restore();
      await server.close();
    }
  });
});

describe("hierarchy: meeting histories", () => {
  it("lists each scoped history once, newest first and ties by descending id", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      const base = { clientId: s.client.id, engagementId: s.e1.id };
      const projectless = await server.store.createMeeting({ ...base, title: "Projectless", date: "2026-01-10" });
      const inProject = await server.store.createMeeting({ ...base, projectId: s.project.id, title: "In project", date: "2026-03-01" });
      const tieA = await server.store.createMeeting({ ...base, title: "Tie A", date: "2026-02-01" });
      const tieB = await server.store.createMeeting({ ...base, title: "Tie B", date: "2026-02-01" });
      const otherEngagement = await server.store.createMeeting({
        clientId: s.client.id,
        engagementId: s.e2.id,
        title: "Second engagement",
        date: "2026-04-01",
      });
      const foreign = await server.store.createMeeting({
        clientId: s.other.id,
        engagementId: (await server.store.snapshot()).engagements.find((e) => e.clientId === s.other.id)!.id,
        title: "Foreign",
        date: "2026-06-01",
      });

      const order = [otherEngagement, inProject, tieA.id < tieB.id ? tieB : tieA, tieA.id < tieB.id ? tieA : tieB, projectless];
      const ids = (fragment: string) =>
        [...fragment.matchAll(/href="\/meetings\/([^"/]+)"/g)].map((m) => m[1]);

      const client = await send(server.origin, `/clients/${s.client.id}`);
      const clientHistory = sectionOf(client.body, "Meeting history");
      assert.deepEqual(ids(clientHistory), order.map((m) => m.id));
      for (const meeting of order) {
        assert.equal(clientHistory.split(`href="/meetings/${meeting.id}"`).length - 1, 1, meeting.title);
        assert.equal(clientHistory.split(`href="/meetings/${meeting.id}/edit"`).length - 1, 1, meeting.title);
      }
      assert.ok(!client.body.includes("Foreign"));

      const engagement = await send(server.origin, `/engagements/${s.e1.id}`);
      assert.deepEqual(ids(sectionOf(engagement.body, "Meeting history")), order.filter((m) => m.id !== otherEngagement.id).map((m) => m.id));
      assert.equal(anchorLabelled(sectionOf(engagement.body, "Meeting history"), "Import transcript").href, `/engagements/${s.e1.id}/transcripts/import`);

      const project = await send(server.origin, `/projects/${s.project.id}`);
      assert.deepEqual(ids(sectionOf(project.body, "Meeting history")), [inProject.id]);
      assert.ok(!project.body.includes("Second engagement"));
      assert.ok(!project.body.includes("Foreign"));
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy: archive inheritance", () => {
  it("inherits notices and hides archived work from rows and totals", async () => {
    const server = await running();
    try {
      const s = await seed(server.store);
      await server.store.setArchived("project", s.project.id, true);

      // The project's task is hidden through its parent, in rows and in totals.
      const client = await send(server.origin, `/clients/${s.client.id}`);
      assert.ok(!client.body.includes(`href="/tasks/${s.projectTask.id}"`));
      assert.ok(client.body.includes(`href="/tasks/${s.onlyTask.id}"`));
      const project = await send(server.origin, `/projects/${s.project.id}`);
      assert.equal(project.status, 200);
      assert.match(mainBody(project.body), /This record is archived/);
      assert.ok(project.body.includes("Restore"), "the directly archived project offers its one Restore");

      // Restoring reveals the work again.
      await server.store.setArchived("project", s.project.id, false);
      const restored = await send(server.origin, `/clients/${s.client.id}`);
      assert.ok(restored.body.includes(`href="/tasks/${s.projectTask.id}"`));

      // An archived client has no usable chooser: every affected list names
      // the existing Restore control in Overview as its prerequisite instead.
      await server.store.setArchived("client", s.client.id, true);
      const hidden = await send(server.origin, `/clients/${s.client.id}`);
      assert.equal(hidden.status, 200);
      const summary = summaryOf(mainBody(hidden.body));
      assert.ok(summary.includes(statusBadge("archived")), "the summary carries the Archived badge");
      assert.match(summary, new RegExp(`<dt>Name</dt><dd>${escapeHtml(s.client.name)}</dd>`));
      // One Restore control, on the client's own record, in Overview.
      assert.equal((hidden.body.match(/>Restore<\/button>/g) ?? []).length, 1);
      assert.match(sectionOf(hidden.body, "Overview"), /action="\/clients\/[^"]+\/unarchive"/);
      const prerequisite = /Use the Restore control in Overview before adding to this archived client\./;
      const affected = [
        "Engagements",
        "Projects",
        "Current tasks",
        "Open blockers",
        "Open questions",
        "Decisions",
        "Meeting history",
      ];
      for (const title of affected) {
        const section = sectionOf(hidden.body, title);
        assert.match(section, prerequisite, title);
        assert.equal(
          anchorsOf(section).filter((a) => a.href.startsWith("/new/") || a.href.endsWith("/new")).length,
          0,
          title,
        );
        assert.ok(!section.includes(`/engagements/${s.e1.id}/projects/new`), title);
        assert.ok(!section.includes(`/clients/${s.client.id}/engagements/new`), title);
      }
      // An archived client still has engagements on file: they are merely
      // hidden, so the new-engagement instruction must not reappear beside the
      // Restore prerequisite. Restoring brings the engagement's own project
      // choice back rather than the client's new-engagement form.
      assert.ok(
        !sectionOf(hidden.body, "Projects").includes("Add an engagement before adding projects."),
        "an archived client never asks for a new engagement before projects",
      );
      // The three nested next-step groups each name the same prerequisite and
      // offer no work-item chooser of their own.
      const nextSteps = sectionOf(hidden.body, "Next steps");
      assert.equal((nextSteps.match(new RegExp(escapeHtml("Use the Restore control in Overview before adding to this archived client."), "g")) ?? []).length, 3);
      assert.ok(!nextSteps.includes("/new/work-item"));

      // Restoring the client brings every scoped chooser back.
      await server.store.setArchived("client", s.client.id, false);
      const visible = await send(server.origin, `/clients/${s.client.id}`);
      assert.equal(
        anchorLabelled(sectionOf(visible.body, "Engagements"), "Add engagement").href,
        `/clients/${s.client.id}/engagements/new`,
      );
      assert.equal(
        anchorsOf(sectionOf(visible.body, "Projects")).filter((a) => a.href.endsWith("/projects/new")).length,
        2,
      );
      assert.equal(
        anchorLabelled(sectionOf(visible.body, "Current tasks"), "Add task").href,
        `/new/task?client=${s.client.id}`,
      );
      assert.equal(
        anchorLabelled(sectionOf(visible.body, "Meeting history"), "Add meeting").href,
        `/new/meeting?client=${s.client.id}`,
      );
      assert.ok(!visible.body.includes("Use the Restore control in Overview before adding"));
    } finally {
      await server.close();
    }
  });
});
