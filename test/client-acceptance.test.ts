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
import { attrOf, visibleText, type Page, type PageElement } from "./page-reader.ts";
import { effectiveCss, frameOf, pxOf } from "./style-rules.ts";
import { icon } from "../src/ui-icons.ts";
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

/** The two themes every effective-style check is made in. */
const THEMES = ["light", "dark"] as const;

/** The one inline stylesheet a served page emits, as the reader receives it. */
function pageStyle(document: string): string {
  const blocks = [...document.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1] ?? "");
  assert.equal(blocks.length, 1, "the served page carries one inline stylesheet");
  return blocks[0] ?? "";
}

/** The px length one effective declaration resolves to, failing when it is absent. */
function lengthIn(css: ReadonlyMap<string, string>, property: string, what: string): number {
  const value = css.get(property) ?? "";
  assert.notEqual(value, "", `${what} states ${property}`);
  return pxOf(value);
}

/**
 * The one element inside a scope whose own class list is exactly this name,
 * matched whole as the markup writes it, so `panelhead` never picks up a
 * longer class name that merely starts with it.
 */
function classed(page: Page, scope: PageElement | undefined, className: string): PageElement | undefined {
  const found = page
    .descendants(scope)
    .filter((element) => attrOf(element, "class") === className);
  return found.length === 1 ? found[0] : undefined;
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

      // Each card states its own decorative glyph in its own header. Record
      // management is the page's footer rather than a card: the archive glyph
      // rides its own disclosure below a plain section heading.
      for (const section of read.sections.filter((one) => one.title !== "Record management")) {
        const head = read.page
          .descendants(section.element)
          .find((element) => attrOf(element, "class") === "panelhead");
        assert.ok(head !== undefined, `${section.title} opens on its own panel header`);
        assert.ok(
          visibleText(read.page.descendants(head).find((element) => element.tag === "h2")) !== "",
          `${section.title}'s header names it`,
        );
        const iconTile = read.page.descendants(head).find((element) => attrOf(element, "class") === "head-icon");
        assert.ok(iconTile !== undefined, `${section.title} has one icon heading`);
        assert.equal(
          read.page
            .descendants(iconTile)
            .filter((element) => element.tag === "svg" && attrOf(element, "aria-hidden") !== undefined).length,
          1,
          `${section.title}'s own header carries one decorative SVG`,
        );
      }

      // Record management stays the footer: a plain section heading, then the
      // archive glyph inside the disclosure summary, before its own label.
      const footer = sectionMarked(main, 'data-panel="record-management"');
      assert.match(footer, /<h2>Record management<\/h2>/, "the footer names itself once");
      assert.doesNotMatch(footer, /class="panelhead"/, "the footer is not a sixth card");
      const footerSummary = read.page
        .descendants(read.management!.element)
        .find((element) => element.tag === "summary");
      assert.ok(footerSummary !== undefined, "the footer offers its archiving disclosure");
      const labelAt = footerSummary!.children.findIndex((child) => visibleText(child) === "Archive client");
      assert.notEqual(labelAt, -1, "the disclosure summary carries the Archive client label");
      assert.equal(
        footerSummary!.children
          .slice(0, labelAt)
          .filter((child) => child.tag === "svg" && attrOf(child, "aria-hidden") !== undefined).length,
        1,
        "the archive icon rides the disclosure summary before its label",
      );
      assert.match(
        footer,
        /<summary><svg class="ico"[^>]*>[\s\S]*?<\/svg><span>Archive client<\/span>/,
        "the archive icon precedes the summary's own label",
      );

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
      assert.equal(openRow!.ownerInitials, "SR", "the owner fact carries the decorative initials beside the name");
      assert.match(
        openRow!.content.outer,
        /<span class="avatar" aria-hidden="true">SR<\/span><span data-fact="owner">Sam Rivera<\/span>/,
        "the initials tile and the stored name sit together in the owner fact",
      );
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

  it("aligns the upper pair's two cards and their header bars at 1366 px", async () => {
    // The two direct cards of `#profile` share a top edge and a header divider
    // line: both take the same top margin, top padding and top border, and both
    // header bars the same minimum block size, so neither card lifts its own
    // divider above its neighbour's. Measured from the served sheet at the
    // laptop width in both themes, against the markup the page actually emits.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const cards = read.sections
        .filter((section) => section.key === "profile" || section.key === "engagements")
        .map((section) => section.element);
      assert.equal(cards.length, 2, "the upper pair holds two cards");
      const heads = cards.map((card) => classed(read.page, card, "panelhead"));
      for (const head of heads) assert.ok(head !== undefined, "each card opens on its own panel header");
      for (const theme of THEMES) {
        for (let index = 0; index < cards.length; index += 1) {
          const card = cards[index]!;
          const css = effectiveCss(style, frameOf(card), { width: 1366, theme });
          const name = read.sections.filter((one) => one.element === card)[0]!.title;
          assert.equal(lengthIn(css, "margin-top", name), 0, `${theme}: ${name} takes no top margin of its own`);
          assert.notEqual(
            css.get("border-top-style") ?? "none",
            "none",
            `${theme}: ${name} keeps a top border for its divider`,
          );
          assert.equal(lengthIn(css, "padding-top", name), 0, `${theme}: ${name} pads above its header evenly`);
          const headCss = effectiveCss(style, frameOf(heads[index]!), { width: 1366, theme });
          assert.equal(lengthIn(headCss, "min-block-size", `${name}'s header`), 64, `${theme}: the 64 px header bar`);
          assert.notEqual(headCss.get("border-bottom-style") ?? "none", "none", `${theme}: ${name}'s header carries its divider`);
          assert.equal(
            lengthIn(headCss, "border-bottom-width", `${name}'s header`),
            lengthIn(css, "border-top-width", name),
            `${theme}: both dividers are the same weight`,
          );
        }
        // Both cards land on the same top coordinate, so neither is pushed down.
        assert.equal(
          lengthIn(effectiveCss(style, frameOf(cards[0]!), { width: 1366, theme }), "margin-top", "Profile"),
          lengthIn(effectiveCss(style, frameOf(cards[1]!), { width: 1366, theme }), "margin-top", "Engagements"),
          `${theme}: the pair shares its top edge`,
        );
        assert.equal(
          lengthIn(effectiveCss(style, frameOf(heads[0]!), { width: 1366, theme }), "min-block-size", "Profile's header"),
          lengthIn(effectiveCss(style, frameOf(heads[1]!), { width: 1366, theme }), "min-block-size", "Engagements' header"),
          `${theme}: the pair shares its header bar height`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("lays the phone header out with the NA tile beside the name and Edit on its own row at 390 px", async () => {
    // The phone rules are read the way the browser resolves them: the Edit
    // client action spans the whole identity grid row rather than sitting in a
    // typo'd selector that matches nothing, the heading takes the phone size,
    // and a longer stored name still wraps instead of widening the page.
    const server = await running();
    try {
      const w = await northwind(server.store);
      const page = await send(server.origin, `/clients/${w.client.id}`);
      assert.equal(page.status, 200);
      const read = new ClientPage(page.body);
      const style = pageStyle(page.body);
      const hero = read.header!.element;
      const edit = read.page.links(hero).find((anchor) => visibleText(anchor) === "Edit client");
      assert.ok(edit !== undefined, "the hero carries its Edit client action");
      const heading = read.page.descendants(hero).find((element) => element.tag === "h1");
      assert.ok(heading !== undefined, "the hero carries the page's one heading");
      const tile = classed(read.page, hero, "hero-initial");
      assert.ok(tile !== undefined, "the hero carries the initials tile");
      for (const theme of THEMES) {
        for (const width of [390, 560]) {
          const heroCss = effectiveCss(style, frameOf(hero), { width, theme });
          assert.match(heroCss.get("grid-template-columns") ?? "", /auto/, `${theme} ${width}: the tile column`);
          assert.equal(heroCss.get("align-items"), "start", `${theme} ${width}: the tile aligns to the top`);
          const tileCss = effectiveCss(style, frameOf(tile!), { width, theme });
          assert.equal(lengthIn(tileCss, "width", `${theme} ${width} tile`), 50, `${theme} ${width}: the 50 px tile`);
          assert.equal(lengthIn(tileCss, "height", `${theme} ${width} tile`), 50, `${theme} ${width}: the 50 px tile`);
          // Edit client spans both columns of the identity grid below the name,
          // so it keeps a reachable row of its own at phone width.
          const editCss = effectiveCss(style, frameOf(edit!), { width, theme });
          assert.equal(editCss.get("grid-column"), "1/-1", `${theme} ${width}: Edit client spans the grid`);
          assert.equal(editCss.get("justify-self"), "start", `${theme} ${width}: Edit client starts its row`);
          assert.ok(lengthIn(editCss, "min-height", `${theme} ${width} Edit client`) >= 24, `${theme} ${width}: a real target`);
          // The heading takes the phone size and can still wrap a longer name.
          const headingCss = effectiveCss(style, frameOf(heading!), { width, theme });
          assert.equal(lengthIn(headingCss, "font-size", `${theme} ${width} heading`), 28, `${theme} ${width}: the phone heading size`);
          assert.equal(headingCss.get("min-width"), "0", `${theme} ${width}: the heading may shrink`);
          assert.equal(headingCss.get("overflow-wrap"), "anywhere", `${theme} ${width}: a long name wraps`);
          // The jump strip trims its inline padding but keeps its hit height, and
          // the board link keeps its auto start margin so it reaches the edge.
          const jump = read.page
            .elements.find((element) => element.tag === "nav" && attrOf(element, "aria-label") === "Client sections");
          assert.ok(jump !== undefined, "the jump strip is a landmark");
          const jumpLink = read.page.links(jump).find((anchor) => visibleText(anchor) === "Profile");
          assert.ok(jumpLink !== undefined, "the jump strip opens on Profile");
          const jumpCss = effectiveCss(style, frameOf(jumpLink!), { width, theme });
          assert.equal(lengthIn(jumpCss, "padding-left", `${theme} ${width} jump link`), 4, `${theme} ${width}: trimmed inline padding`);
          assert.ok(lengthIn(jumpCss, "min-height", `${theme} ${width} jump link`) >= 44, `${theme} ${width}: the hit area is kept`);
          const board = read.page.links(jump).find((anchor) => visibleText(anchor) === "Client board");
          assert.ok(board !== undefined, "the jump strip ends on the board link");
          assert.equal(effectiveCss(style, frameOf(board!), { width, theme }).get("margin-left"), "auto", `${theme} ${width}: the board link starts its own row edge`);
          assert.equal(effectiveCss(style, frameOf(board!), { width, theme }).get("flex-wrap"), "nowrap", `${theme} ${width}: its glyphs stay with its label`);
        }
        // Desktop keeps the larger heading and the trailing Edit action.
        const desktopHeading = effectiveCss(style, frameOf(heading!), { width: 1366, theme });
        assert.equal(lengthIn(desktopHeading, "font-size", `${theme} desktop heading`), 32, `${theme}: the desktop heading size`);
        assert.equal(effectiveCss(style, frameOf(edit!), { width: 1366, theme }).get("justify-self"), "end", `${theme}: the trailing Edit`);
      }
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
