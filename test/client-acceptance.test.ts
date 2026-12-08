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

describe("client page: the approved mockup, component for component", () => {
  it("opens on a patterned hero, a jump bar, the two-card pair and its work stacks", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({
        name: "Northwind Traders",
        background: "A trading house",
        contacts: "ops@northwind.test",
      });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        status: "planned",
      });
      const task = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        projectId: project.id,
        title: "Draft scope",
        owner: "Dana",
        priority: "high",
        status: "open",
        dueDate: "2028-02-20",
      });
      await server.store.createMeeting({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Kickoff",
        date: "2028-12-03",
      });

      const page = await send(server.origin, `/clients/${client.id}`);
      assert.equal(page.status, 200);
      const main = mainBody(page.body);
      const read = new ClientPage(page.body);

      // The hero: the decorative contour artwork, the initials, the Client
      // profile label, the one h1, the status pill, the visible engagement
      // count and the trailing Edit client control.
      const hero = /<header[^>]*class="[^"]*client-header[^"]*"[^>]*data-client-header>([\s\S]*?)<\/header>/.exec(main);
      assert.notEqual(hero, null, "the page opens on its composed client header");
      const header = hero![1];
      assert.match(header, /<svg class="waves"/, "the hero carries the contour artwork");
      assert.equal(read.header?.initials, "NT", "the initials are decorative, from the stored name");
      assert.ok(textOf(header).includes("Client profile"));
      assert.equal(read.header?.name, "Northwind Traders", "the hero carries the one h1");
      assert.equal(read.header?.status, "Active", "the hero badges the stored status");
      assert.equal(read.header?.engagementCount, 1, "the hero states the visible engagement count");
      assert.equal(read.header?.edit?.label, "Edit client");
      assert.equal(read.header?.edit?.href, `/clients/${client.id}/edit`);

      // The jump bar: Profile, Work, Meetings and the client's own board.
      assert.deepEqual(
        read.jump.map((entry) => [entry.label, entry.href]),
        [
          ["Profile", "#profile"],
          ["Work", "#work"],
          ["Meetings", "#meetings"],
          ["Client board", `/clients/${client.id}/kanban`],
        ],
      );

      // The top bar's breadcrumb ends visibly at Clients: the banner below it
      // already names this client, so no second drawn copy of the name sits in
      // the Location row. The client's own Location link stays in the document,
      // where the shell's navigation readers still find the ancestry.
      assert.deepEqual(
        read.location.map((entry) => [entry.label, entry.href]),
        [
          ["Workspace", ""],
          ["Clients", ""],
        ],
        "the drawn breadcrumb is Workspace then Clients",
      );
      // The client's own Location link still sits in the one Location landmark,
      // so a screen reader and the shell's ancestry reader keep the chain.
      const locationNav = read.page.elements.find(
        (element) => element.tag === "nav" && element.attrs.some((one) => one.name === "aria-label" && one.value === "Location"),
      );
      assert.ok(locationNav !== undefined, "the page carries its one Location landmark");
      assert.equal(
        read.page.withHref(`/clients/${client.id}`).filter((anchor) => anchor.ancestors.includes(locationNav)).length,
        1,
        "the Location landmark still links this client",
      );

      // The card order of the page: Profile beside Engagements, Current tasks
      // and the work groups on the left, Meetings above Decisions on the right,
      // then Record management last.
      assert.deepEqual(
        read.sections.map((section) => section.title),
        ["Profile", "Engagements", "Current tasks", "Meetings", "Decisions", "Record management"],
      );
      const at = (marker: string): number => main.indexOf(`${marker} class=`);
      assert.ok(at('data-work-group="current-tasks"') < at('data-panel="meetings"'), "Current tasks leads the lower grid");
      assert.ok(at('data-panel="meetings"') < at('data-work-group="decisions"'), "Meetings sits above Decisions");
      assert.ok(at('data-work-group="decisions"') < at('data-panel="record-management"'), "Record management is last");

      // Each card states its own icon in the header. Record management is the
      // page's footer rather than a card: the archive glyph rides its own
      // disclosure below a plain section heading, so it is read there instead.
      for (const section of read.sections.filter((one) => one.title !== "Record management")) {
        const head = /<div class="panelhead">([\s\S]*?)<\/h2>/.exec(section.element.outer)?.[1] ?? "";
        assert.notEqual(head, "", `${section.title} has a panel header`);
        assert.match(head, /<span class="head-icon"><svg class="ico"/, `${section.title} has an icon heading`);
      }
      const footer = sectionMarked(main, 'data-panel="record-management"');
      assert.match(footer, /<h2>Record management<\/h2>/, "the footer names itself once");
      assert.doesNotMatch(footer, /class="panelhead"/, "the footer is not a sixth card");
      assert.match(
        footer,
        /<summary><svg class="ico"[^>]*>[\s\S]*?<\/svg><span>Archive client<\/span>/,
        "the archive icon and label ride the disclosure",
      );
      assert.equal(
        anchorLabelled(sectionMarked(main, 'data-panel="engagements"'), "Add engagement"),
        `/clients/${client.id}/engagements/new`,
      );

      // The profile facts are divided label/value rows in the stored order.
      assert.deepEqual(read.profile.map((fact) => fact.label), ["Background", "Contacts"]);
      assert.match(main, /<div class="profile"[^>]*><dl>/, "the facts are one divided profile block");

      // One linked engagement with its status, a folder project card with that
      // project's four labelled counts, and one scoped Add project.
      const row = read.engagement(engagement.id);
      assert.ok(row !== undefined, "the engagement row is read by its own id");
      assert.equal(row.name, "Discovery");
      assert.equal(row.href, `/engagements/${engagement.id}`);
      assert.equal(row.status, "Active");
      assert.deepEqual(row.projects.map((one) => [one.name, one.status]), [["Prototype", "Planned"]]);
      assert.deepEqual(row.projects[0]?.counts.map((one) => [one.count, one.wording]), [
        [1, "Open"],
        [0, "In progress"],
        [0, "Waiting"],
        [0, "Done"],
      ]);
      assert.equal(anchorLabelled(sectionMarked(main, 'data-panel="engagements"'), "Add project"), `/engagements/${engagement.id}/projects/new`);
      // A single project covering every visible task states the counts once, so
      // the engagement prints no second tally of the same scope.
      assert.deepEqual(row.tally, [], "one project covering all tasks states the counts once");

      // The Current tasks card: a filled Add task, then the linked title and its
      // pencil above the owner, priority, status and date.
      const taskCard = sectionMarked(main, 'data-work-group="current-tasks"');
      assert.equal(anchorLabelled(taskCard, "Add task"), `/new/task?client=${client.id}`);
      assert.match(taskCard, /class="action-primary/, "Add task is the filled primary action");
      const taskRow = read.tasks[0];
      assert.equal(taskRow?.title, "Draft scope");
      assert.equal(taskRow?.href, `/tasks/${task.id}`);
      assert.equal(taskRow?.owner, "Dana");
      assert.equal(taskRow?.priority, "High");
      assert.equal(taskRow?.status, "Open");
      assert.equal(taskRow?.datetime, "2028-02-20");
      assert.equal(taskRow?.editHref, `/tasks/${task.id}/edit`);
      assert.match(taskCard, /<span class="avatar"/, "the owner is introduced by decorative initials");
      assert.match(taskCard, /<time datetime="2028-02-20">/, "the date is a readable calendar day");

      // Meetings and Decisions each carry their own quiet Add.
      assert.equal(anchorLabelled(sectionMarked(main, 'data-panel="meetings"'), "Add meeting"), `/new/meeting?client=${client.id}`);
      assert.equal(anchorLabelled(sectionMarked(main, 'data-work-group="decisions"'), "Add work item"), `/new/work-item?client=${client.id}`);
      assert.match(sectionMarked(main, 'data-panel="meetings"'), /<div class="daybox"/, "a meeting row carries its month-and-day tile");
      assert.match(sectionMarked(main, 'data-panel="record-management"'), /archive-control|archive-notice/);
    } finally {
      await server.close();
    }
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
