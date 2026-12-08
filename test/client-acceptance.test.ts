/**
 * The client page against its approved mockup, and the two acceptance cases.
 *
 * Everything is read from the page the application serves: the hero's initials,
 * status, engagement count and Edit; the jump bar; the card order and each
 * card's icon header; the scoped project and engagement counts (D2); and the
 * December meeting's tile, title link and pencil (D3), followed end to end.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ClientPage } from "./client-page.ts";
import { attrOf } from "./page-reader.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import type { Client, Engagement, Meeting, Project, Task, WorkItem } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-acceptance-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(origin: string, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, origin), { method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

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

/** The page's main region, where its cards live. */
function mainBody(document: string): string {
  return /<main id="main">([\s\S]*?)<\/main>/.exec(document)?.[1] ?? "";
}

/** One `<section>` by the marker attribute it carries, whole. */
function sectionMarked(document: string, marker: string): string {
  const open = document.indexOf(`${marker} class=`);
  if (open < 0) return "";
  const start = document.lastIndexOf("<section", open);
  return document.slice(start, document.indexOf("</section>", open) + "</section>".length);
}

/** The readable text of a fragment, tags removed and entities decoded. */
function textOf(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** The one anchor of a fragment whose visible label is exactly `label`. */
function anchorLabelled(fragment: string, label: string): string {
  const found = [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .map((match) => ({
      href: /\bhref="([^"]*)"/.exec(match[1])?.[1] ?? "",
      label: textOf(match[2]),
    }))
    .filter((anchor) => anchor.label === label);
  assert.equal(found.length, 1, `exactly one "${label}" anchor`);
  return found[0].href;
}

/**
 * The approved mockup's own composition as stored records: Northwind Advisory
 * as the first client of a fresh store, its five profile fields, one planned
 * engagement with its planned project, dated tasks covering every workflow
 * status, a meeting and an open decision. Every value is a stored value, so the
 * page under test renders records rather than a fixture's markup.
 */
async function northwind(store: Store): Promise<{
  readonly client: Client;
  readonly engagement: Engagement;
  readonly project: Project;
  readonly open: Task;
  readonly inProgress: Task;
  readonly waiting: Task;
  readonly done: Task;
  readonly meeting: Meeting;
  readonly decision: WorkItem;
}> {
  const client = await store.createClient({
    name: "Northwind Advisory",
    background: "A synthetic client for trying the app.",
    contacts: "Sample contacts",
    stakeholders: "Sample stakeholders",
    requirements: "Sample requirements",
    objectives: "Grow recurring revenue",
  });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Q1 growth plan",
    status: "planned",
  });
  const project = await store.createProject({
    engagementId: engagement.id,
    name: "Pricing review",
    status: "planned",
  });
  const base = { clientId: client.id, engagementId: engagement.id, projectId: project.id };
  const open = await store.createTask({
    ...base,
    title: "Draft the quarterly plan",
    owner: "Sam Rivera",
    priority: "high",
    status: "open",
    dueDate: "2001-12-02",
  });
  const inProgress = await store.createTask({
    ...base,
    title: "Collect last year's figures",
    owner: "Ana Cole",
    priority: "low",
    status: "in_progress",
    dueDate: "2001-12-09",
  });
  const waiting = await store.createTask({
    ...base,
    title: "Wait for the finance sign-off",
    owner: "Lee Park",
    priority: "low",
    status: "waiting",
    dueDate: "2001-12-18",
  });
  const done = await store.createTask({ ...base, title: "Close out the pricing sheet", status: "done" });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Weekly check-in",
    date: "2026-12-03",
  });
  const decision = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    kind: "decision",
    title: "Pricing sheet is out of date",
    state: "open",
  });
  return { client, engagement, project, open, inProgress, waiting, done, meeting, decision };
}

describe("client page: the approved mockup, component for component", () => {
  it("draws the Northwind profile, its cards, rows and their stored statuses", async () => {
    const server = await running();
    try {
      const w = await northwind(server.store);
      const path = `/clients/${w.client.id}`;
      const page = await send(server.origin, path);
      assert.equal(page.status, 200);
      const main = mainBody(page.body);
      const read = new ClientPage(page.body);

      // The contour banner: decorative artwork, the NA tile, the Client profile
      // label, the one h1, the Active status, the visible engagement count and
      // the trailing pencil Edit client action.
      const hero = read.header;
      assert.ok(hero !== undefined, "the page opens on its composed client header");
      const artwork = read.page
        .descendants(hero!.element)
        .find((element) => element.tag === "svg" && element.attrs.some((one) => one.name === "class" && one.value === "waves"));
      assert.ok(artwork !== undefined, "the hero carries its decorative artwork");
      assert.match(artwork!.outer, /viewBox="0 0 240 180"/, "the artwork is the reference's own box");
      assert.equal(
        read.page.descendants(artwork!).filter((element) => element.tag === "path").length,
        31,
        "the artwork is the reference's closely spaced contour paths",
      );
      assert.equal(hero!.initials, "NA", "the initials are decorative, from the stored name");
      assert.equal(hero!.type, "Client profile");
      assert.equal(hero!.name, "Northwind Advisory", "the hero carries the one h1");
      assert.equal(hero!.status, "Active", "the hero badges the stored status");
      assert.equal(hero!.engagementCount, 1, "the hero states the visible engagement count");
      assert.equal(hero!.edit?.label, "Edit client");
      assert.equal(hero!.edit?.href, `${path}/edit`);

      // The jump bar: Profile, Work, Meetings and the client's own board — the
      // board link is one anchor with a glyph on each side of its label.
      assert.deepEqual(
        read.jump.map((entry) => [entry.label, entry.href]),
        [
          ["Profile", "#profile"],
          ["Work", "#work"],
          ["Meetings", "#meetings"],
          ["Client board", `${path}/kanban`],
        ],
      );
      assert.deepEqual(
        { label: read.boardLink?.label, href: read.boardLink?.href, before: read.boardLink?.before, after: read.boardLink?.after },
        { label: "Client board", href: `${path}/kanban`, before: 1, after: 1 },
        "the board link carries its glyphs",
      );
      for (const href of ["#profile", "#work", "#meetings"]) {
        assert.ok(read.jumpTarget(href) !== undefined, `${href} lands on a real section`);
      }

      // The shell's breadcrumb is the whole known chain.
      assert.deepEqual(
        read.location.map((entry) => [entry.label, entry.href]),
        [
          ["Workspace", ""],
          ["Clients", ""],
          ["Northwind Advisory", path],
        ],
        "the breadcrumb is Workspace, Clients, then this client",
      );

      // The card order: Profile beside Engagements, Current tasks and the work
      // groups on the left, Meetings above Decisions on the right, then Record
      // management last.
      assert.deepEqual(
        read.sections.map((section) => section.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
      );
      const at = (marker: string): number => main.indexOf(`${marker} class=`);
      assert.ok(at('data-panel="profile"') < at('data-panel="engagements"'), "Profile leads the upper pair");
      assert.ok(at('data-work-group="current-tasks"') < at('data-panel="meetings"'), "Current tasks leads the lower grid");
      assert.ok(at('data-panel="meetings"') < at('data-work-group="decisions"'), "Meetings sits above Decisions");
      assert.ok(at('data-work-group="decisions"') < at('data-panel="record-management"'), "Record management is last");

      // Each card states its own icon in the header. Record management is the
      // page's footer rather than a card: the archive glyph rides its own
      // disclosure below a plain section heading.
      for (const section of read.sections.filter((one) => one.title !== "Record management")) {
        assert.equal(
          read.page
            .descendants(section.element)
            .filter((element) => element.attrs.some((one) => one.name === "class" && one.value === "head-icon")).length,
          1,
          `${section.title} has one icon heading`,
        );
      }

      // The five profile facts, as labelled values in stored order.
      assert.deepEqual(
        read.profile.map((fact) => [fact.label, fact.value]),
        [
          ["Background", "A synthetic client for trying the app."],
          ["Contacts", "Sample contacts"],
          ["Stakeholders", "Sample stakeholders"],
          ["Requirements", "Sample requirements"],
          ["Objectives", "Grow recurring revenue"],
        ],
      );

      // The one engagement row: its linked name and Planned badge, the Project
      // inset with the folder-linked Pricing review and its four counts, then
      // its scoped Add project.
      const row = read.engagement(w.engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      assert.equal(row.name, "Q1 growth plan");
      assert.equal(row.href, `/engagements/${w.engagement.id}`);
      assert.equal(row.status, "Planned");
      assert.deepEqual(row.projects.map((one) => [one.name, one.status]), [["Pricing review", "Planned"]]);
      assert.equal(row.project(w.project.id)?.href, `/projects/${w.project.id}`);
      assert.deepEqual(row.project(w.project.id)?.counts.map((one) => [one.count, one.wording]), [
        [1, "Open"],
        [1, "In progress"],
        [1, "Waiting"],
        [1, "Done"],
      ]);
      assert.deepEqual(row.tally, [], "one project covering all tasks states the counts once");
      assert.equal(
        anchorLabelled(sectionMarked(main, 'data-panel="engagements"'), "Add engagement"),
        `${path}/engagements/new`,
      );
      assert.equal(row.addProject?.label, "Add project");
      assert.equal(row.addProject?.href, `/engagements/${w.engagement.id}/projects/new`);

      // The Current tasks card: a filled Add task, then one row per unfinished
      // task — linked title and named pencil above owner, priority, status and
      // date, with the urgency beneath a past-due row.
      const tasks = read.section("current-tasks");
      assert.ok(tasks !== undefined);
      assert.equal(tasks!.link("Add task")?.href, `/new/task?client=${w.client.id}`);
      assert.deepEqual(
        tasks!.rows.map((one) => one.id),
        [w.open.id, w.inProgress.id, w.waiting.id],
        "the done task is not a current task",
      );
      const openRow = tasks!.row(w.open.id);
      assert.ok(openRow !== undefined);
      assert.equal(openRow!.title, "Draft the quarterly plan");
      assert.equal(openRow!.href, `/tasks/${w.open.id}`);
      assert.equal(openRow!.owner, "Sam Rivera", "the owner is read inside its own fact");
      assert.equal(openRow!.priority, "High");
      assert.equal(openRow!.status, "Open");
      assert.equal(openRow!.datetime, "2001-12-02", "the date is a readable calendar day");
      assert.equal(openRow!.editHref, `/tasks/${w.open.id}/edit`);
      assert.equal(openRow!.editName, "Edit Draft the quarterly plan", "the pencil is named");
      assert.notEqual(openRow!.urgency, "", "a past-due row prints its urgency beneath");
      assert.equal(tasks!.row(w.inProgress.id)?.status, "In progress");
      assert.equal(tasks!.row(w.inProgress.id)?.priority, "Low");
      assert.equal(tasks!.row(w.waiting.id)?.status, "Waiting");

      // Meetings: the header's own Add meeting, then a row with its month-and-day
      // tile, its linked title, its full date and its named pencil.
      const meetings = read.meetingsSection;
      assert.ok(meetings !== undefined);
      assert.equal(meetings!.link("Add meeting")?.href, `/new/meeting?client=${w.client.id}`);
      const meetingRow = meetings!.row(w.meeting.id);
      assert.ok(meetingRow !== undefined, "the meeting row is read by its own stored id");
      assert.equal(meetingRow!.tileMonth, "DEC");
      assert.equal(meetingRow!.tileDay, "03");
      assert.equal(meetingRow!.title, "Weekly check-in");
      assert.equal(meetingRow!.date, "Thu 3 Dec 2026");
      assert.equal(meetingRow!.datetime, "2026-12-03");
      assert.equal(meetingRow!.editHref, `/meetings/${w.meeting.id}/edit`);
      assert.equal(meetingRow!.editName, "Edit Weekly check-in");

      // Decisions: the header's own Add work item, then the open decision with
      // its kind, its state chip and its named pencil.
      const decisions = read.section("decisions");
      assert.ok(decisions !== undefined);
      assert.equal(decisions!.link("Add work item")?.href, `/new/work-item?client=${w.client.id}`);
      const decisionRow = decisions!.row(w.decision.id);
      assert.ok(decisionRow !== undefined);
      assert.equal(decisionRow!.title, "Pricing sheet is out of date");
      assert.equal(decisionRow!.kind, "Decision");
      assert.equal(decisionRow!.status, "Open");
      assert.equal(decisionRow!.editHref, `/items/${w.decision.id}/edit`);
      assert.equal(decisionRow!.editName, "Edit Pricing sheet is out of date");

      // Record management: the archive-icon disclosure and its confirmation.
      const management = read.management;
      assert.ok(management !== undefined);
      assert.equal(management!.title, "Record management");
      assert.deepEqual(
        management!.forms.map((form) => [form.action, form.method]),
        [[`/clients/${w.client.id}/archive`, "post"]],
        "the footer offers the one archive confirmation",
      );
      assert.match(sectionMarked(main, 'data-panel="record-management"'), /Confirm archive/);

      // Every stored status the page distinguishes carries its own tone marker,
      // and the stylesheet re-points those markers at the profile's tone tokens
      // so Active reads success, Planned and Open neutral and In progress info.
      for (const [scope, name, value] of [
        [hero!.element, "data-fact", "status"],
        [row.element, "data-fact", "name"],
        [openRow!.content, "data-fact", "status"],
        [decisionRow!.content, "data-fact", "state"],
      ] as const) {
        const marked = read.page
          .within(scope, name)
          .filter((element) => attrOf(element, name) === value && attrOf(element, "data-value") !== "");
        assert.equal(marked.length, 1, `the ${value} fact carries its stored value`);
      }
      assert.equal(attrOf(read.page.within(hero!.element, "data-fact").find((one) => attrOf(one, "data-fact") === "status")!, "data-value"), "active");
      assert.equal(attrOf(read.page.within(row.element, "data-fact").find((one) => attrOf(one, "data-fact") === "name")!, "data-value"), "planned");
      assert.equal(attrOf(read.page.within(openRow!.content, "data-fact").find((one) => attrOf(one, "data-fact") === "status")!, "data-value"), "open");
    } finally {
      await server.close();
    }
  });

  it("resolves the profile's badge tones from the stored values, in both themes", () => {
    // The shared helper maps Active, Planned, Open and In progress onto one
    // information pair; the client page's own rules re-point the marker it puts
    // on each stored value, scoped to the hero and the profile and work grids.
    // The neutral pair is the stylesheet's muted surface, not a token pair of
    // its own; success and info are the profile's existing pairs.
    const pairs: readonly (readonly [string, string])[] = [
      ["active", "success-bg"],
      ["planned", "surface-muted"],
      ["open", "surface-muted"],
      ["in_progress", "info-bg"],
    ];
    for (const [value, token] of pairs) {
      const rule = new RegExp(
        `\\[data-value=${value}\\][^{}]*\\{background:var\\(--${token}\\)`,
      );
      assert.match(UI_STYLE, rule, `${value} reads the ${token} pair`);
    }
    assert.match(UI_STYLE, /\.client-grid ul\.counts>li\[data-value=open\]>\.badge\{color:var\(--text\)/);
    assert.match(UI_STYLE, /ul\.counts \.badge\{[^}]*background-color:transparent/, "count labels stay transparent");
  });
});

describe("client page: the acceptance cases", () => {
  it("D2: scopes each project's four counts to that project alone", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Pricing client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Pricing" });
      const pricing = await server.store.createProject({ engagementId: engagement.id, name: "Pricing" });
      const audit = await server.store.createProject({ engagementId: engagement.id, name: "Audit" });
      const base = { clientId: client.id, engagementId: engagement.id };
      await server.store.createTask({
        ...base,
        projectId: pricing.id,
        title: "One open in Pricing",
        status: "open",
      });
      await server.store.createTask({
        ...base,
        projectId: pricing.id,
        title: "One waiting in Pricing",
        status: "waiting",
      });
      await server.store.createTask({
        ...base,
        projectId: audit.id,
        title: "One done in Audit",
        status: "done",
      });

      const page = await send(server.origin, `/clients/${client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const row = read.engagement(engagement.id);
      assert.ok(row !== undefined);

      // Pricing's own tally: one open, nothing in progress, one waiting, no done.
      assert.deepEqual(row.project(pricing.id)?.counts.map((one) => [one.wording, one.count]), [
        ["Open", 1],
        ["In progress", 0],
        ["Waiting", 1],
        ["Done", 0],
      ]);
      // Audit's own tally: its single done task and nothing else.
      assert.deepEqual(row.project(audit.id)?.counts.map((one) => [one.wording, one.count]), [
        ["Open", 0],
        ["In progress", 0],
        ["Waiting", 0],
        ["Done", 1],
      ]);
      // Two visible projects make the engagement's scope wider than either, so
      // the engagement states its own four counts beside them, once.
      assert.deepEqual(row.tally.map((one) => [one.wording, one.count]), [
        ["Open", 1],
        ["In progress", 0],
        ["Waiting", 1],
        ["Done", 1],
      ]);
    } finally {
      await server.close();
    }
  });

  it("D3: tiles a December meeting and follows its title and its pencil on both routes", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Meeting client" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      const meeting = await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Weekly check-in",
        date: "2026-12-03",
      });

      // The same stored meeting is read inside each Meetings panel: the client
      // profile's own work panel and the engagement detail's detail panel.
      for (const path of [`/clients/${client.id}`, `/engagements/${engagement.id}`]) {
        const page = await send(server.origin, path);
        assert.equal(page.status, 200, path);
        const read = new ClientPage(page.body);
        const section = read.meetingsSection;
        assert.ok(section !== undefined, `${path} carries its one Meetings panel`);
        assert.equal(section.title, "Meetings", `${path} names the panel`);
        assert.deepEqual(
          section.rows.map((row) => row.id),
          [meeting.id],
          `${path} shows exactly this meeting in its Meetings panel`,
        );
        const row = read.meeting(meeting.id);
        assert.ok(row !== undefined, `${path}: the meeting row is read by its own stored id`);
        // The tile words the stored calendar date itself: DEC and 03, no
        // local-time shift of the day.
        assert.equal(row.tileMonth, "DEC", `${path}: the month tile`);
        assert.equal(row.tileDay, "03", `${path}: the day tile`);
        // The middle stack reads the linked title over the readable date.
        assert.equal(row.title, "Weekly check-in", `${path}: the linked title`);
        assert.equal(row.date, "Thu 3 Dec 2026", `${path}: the readable date`);
        assert.equal(row.datetime, "2026-12-03", `${path}: the stored date beside it`);
        // The pencil is named with the meeting's own title and opens its edit.
        assert.equal(row.href, `/meetings/${meeting.id}`, `${path}: the title destination`);
        assert.equal(row.editHref, `/meetings/${meeting.id}/edit`, `${path}: the pencil destination`);
        assert.equal(row.editName, "Edit Weekly check-in", `${path}: the pencil is named`);
      }

      // Following both destinations returns the meeting's own detail and edit
      // pages, from the same meeting the rows name.
      const page = await send(server.origin, `/clients/${client.id}`);
      const row = new ClientPage(page.body).meeting(meeting.id);
      assert.ok(row !== undefined);
      const detail = await send(server.origin, row.href);
      assert.equal(detail.status, 200);
      assert.ok(textOf(mainBody(detail.body)).includes("Weekly check-in"), "the detail page names the meeting");
      assert.ok(detail.body.includes("2026-12-03"), "the detail page keeps the stored date");
      const edit = await send(server.origin, row.editHref);
      assert.equal(edit.status, 200);
      assert.match(edit.body, /<form[^>]*method="POST"/i, "the edit page is a real form");
      assert.ok(edit.body.includes('name="title"'), "the edit form holds the title field");
      assert.notEqual(detail.body, edit.body, "the two destinations are different pages");
    } finally {
      await server.close();
    }
  });
});
