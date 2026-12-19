/**
 * Remembered Show done and Show closed on the standalone Project page, end to
 * end over real loopback HTTP: the shared preference form stores each choice,
 * the canonical project destination comes back, the Work panel partitions each
 * family's complete eligible selection and reveals the finished rows under
 * their own periods while the scope tally keeps counting the whole selection.
 * The fixtures are temporary version-6 workspaces so an undated legacy finished
 * record can exist beside a dated one, which no current write can produce.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type Routes } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { attrOf, type Page, type PageElement } from "./page-reader.ts";
import { readRecord, type RecordRow } from "./record-page.ts";
import {
  readHistoryPeriodsIn,
  readScopedHistorySwitch,
  type HistoryPeriodReading,
} from "./history-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "project-history-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** One loopback request with the canonical Host header and an optional cookie. */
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

/** The single Set-Cookie header's name=value pair, or "". */
function cookieOf(reply: Reply): string {
  const raw = reply.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (first ?? "").split(";")[0] ?? "";
}

/** A fixed local-noon clock on the named day. */
function localNoon(year: number, month: number, day: number): () => Date {
  const at = new Date(year, month - 1, day, 12, 0, 0, 0);
  return () => at;
}

const CLIENT = {
  id: "client-1",
  name: "Northwind Advisory",
  background: "",
  contacts: "",
  stakeholders: "",
  requirements: "",
  objectives: "",
};
const ENGAGEMENT = {
  id: "engagement-1",
  clientId: "client-1",
  name: "Discovery",
  objectives: "",
  status: "active",
};
const SIBLING_ENGAGEMENT = {
  id: "engagement-2",
  clientId: "client-1",
  name: "Delivery",
  objectives: "",
  status: "active",
};

/** The base document: one client, its engagement, meetings, and one project. */
function documentOf(
  project: Record<string, unknown>,
  tasks: Record<string, unknown>[],
  items: Record<string, unknown>[],
): Record<string, unknown> {
  return {
    schemaVersion: 6,
    clients: [CLIENT],
    engagements: [ENGAGEMENT, SIBLING_ENGAGEMENT],
    projects: [project],
    tasks,
    items,
    meetings: [],
    activity: [],
    nextActivityId: 1,
    transcripts: [],
    nextIds: { clients: 2, engagements: 3, projects: 10, tasks: tasks.length + 10, items: items.length + 10, meetings: 1 },
  };
}

function taskDoc(
  id: string,
  title: string,
  status: string,
  projectId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId,
    title,
    status,
    priority: "normal",
    owner: "",
    context: "",
    ...extra,
  };
}

function itemDoc(
  id: string,
  title: string,
  state: string,
  projectId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId,
    kind: "decision",
    title,
    context: "",
    state,
    ...extra,
  };
}

async function seeded(document: Record<string, unknown>): Promise<string> {
  const directory = tempDir();
  writeFileSync(join(directory, "workspace.json"), JSON.stringify(document), "utf8");
  return directory;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start the production table over the seeded directory with a fixed clock. */
async function started(directory: string, clock: () => Date): Promise<Running> {
  const store = await openStore(directory, { now: clock });
  const server = await startServer({
    store,
    port: 0,
    routes: { ...registerRoutes(store), ...appRoutes(store, { now: clock }) } as Routes,
  });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** Read the period disclosures under one family's group, with its revealed rows. */
function periodsOf(
  page: Page,
  family: PageElement,
  rows: readonly RecordRow[],
): readonly HistoryPeriodReading<RecordRow>[] {
  return readHistoryPeriodsIn(page, family, (element) => {
    const id = attrOf(element, "data-record-id");
    const found = rows.find((row) => row.id === id);
    assert.ok(found !== undefined, `the revealed row ${id} was read from the record page`);
    return found;
  });
}

/** The tally pairs and open-item sentence a project's Details still states. */
function tallyOf(body: string): {
  readonly counts: number[];
  readonly labels: string[];
  readonly openItems: string;
} {
  const record = readRecord(body);
  const tally = record.tally(record.section("Details").element);
  return {
    counts: tally.pairs.map((pair) => pair.count),
    labels: tally.pairs.map((pair) => pair.label),
    openItems: tally.openItems,
  };
}

describe("Project page: remembered Show done and Show closed at 18 December 2026", () => {
  it("D1: hides each family's finished rows behind its own switch and reveals them under their periods", async () => {
    const directory = await seeded(
      documentOf(
        { id: "project-1", engagementId: "engagement-1", name: "Discovery", objectives: "Interview ten users.", status: "planned" },
        [
          taskDoc("task-1", "Draft the brief", "open", "project-1", { dueDate: "2026-12-21" }),
          taskDoc("task-2", "Sign off the brief", "done", "project-1", { finishedOn: "2026-12-17" }),
        ],
        [
          itemDoc("item-1", "Access question", "open", "project-1"),
          itemDoc("item-2", "Sign-off decision", "closed", "project-1", { finishedOn: "2026-12-10" }),
        ],
      ),
    );
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const initial = await send(app.origin, { path: "/projects/project-1" });
      assert.equal(initial.status, 200, "the project page answers");
      const record = readRecord(initial.body);
      const work = record.section("Work");

      // Both families keep their headings and offered switches; only the
      // active records are listed on arrival, in stored order.
      assert.deepEqual(
        record.groups(work.element).map((group) => group.title),
        ["Tasks", "Work items"],
        "the Work panel draws Tasks then Work items",
      );
      const tasks = record.group(work.element, "Tasks");
      const items = record.group(work.element, "Work items");
      assert.deepEqual(tasks.rows.map((row) => row.title), ["Draft the brief"]);
      assert.deepEqual(items.rows.map((row) => row.title), ["Access question"]);
      assert.deepEqual(tasks.rows[0]?.detailHref, "/tasks/task-1");
      assert.deepEqual(tasks.rows[0]?.editHref, "/tasks/task-1/edit");
      assert.deepEqual(items.rows[0]?.detailHref, "/items/item-1");
      assert.deepEqual(items.rows[0]?.editHref, "/items/item-1/edit");
      assert.deepEqual(record.revealedRows(work.element), [], "no finished row is drawn while both switches are off");

      // Each family has its own independent off switch counting the finished
      // partition before the preference is applied.
      const doneSwitch = readScopedHistorySwitch(record.page, tasks.element, "done");
      assert.equal(doneSwitch.label, "Show done 1", "the done task is counted behind Show done");
      assert.equal(doneSwitch.enabled, false, "Show done starts off");
      assert.equal(doneSwitch.formAction, "/preferences/history", "the switch is the shared preference form");
      assert.equal(doneSwitch.formMethod, "post");
      assert.deepEqual(doneSwitch.fields, {
        kind: "done",
        value: "1",
        returnTo: "/projects/project-1",
      }, "the off switch submits the on value and the canonical project destination");
      const closedSwitch = readScopedHistorySwitch(record.page, items.element, "closed");
      assert.equal(closedSwitch.label, "Show closed 1", "the closed item is counted behind Show closed");
      assert.equal(closedSwitch.enabled, false, "Show closed starts off");
      assert.deepEqual(closedSwitch.fields, {
        kind: "closed",
        value: "1",
        returnTo: "/projects/project-1",
      });

      // The tally counts the complete project selection throughout.
      assert.deepEqual(tallyOf(initial.body), {
        counts: [1, 0, 0, 1],
        labels: ["Open", "In progress", "Waiting", "Done"],
        openItems: "1 open work item",
      });

      // Activate Show done exactly as the browser would: one redirect back to
      // the canonical project destination and one remembered-choice cookie.
      const donePosted = await send(app.origin, {
        method: "POST",
        path: doneSwitch.formAction,
        form: doneSwitch.fields,
      });
      assert.equal(donePosted.status, 303, "the preference handler answers one redirect");
      assert.equal(donePosted.headers["location"], "/projects/project-1", "the redirect is the project canonical path");
      const doneCookie = cookieOf(donePosted);
      assert.equal(doneCookie, "devmesh_show_done=1", "the done choice is remembered under its own cookie");

      // Reloading with that cookie reveals the done task alone under This week,
      // with its finish date, its Done badge and both destinations; the closed
      // item stays hidden behind its own switch.
      const doneShown = await send(app.origin, { path: "/projects/project-1", cookie: doneCookie });
      const shown = readRecord(doneShown.body);
      const shownWork = shown.section("Work");
      const shownTasks = shown.group(shownWork.element, "Tasks");
      const shownItems = shown.group(shownWork.element, "Work items");
      assert.equal(
        readScopedHistorySwitch(shown.page, shownTasks.element, "done").enabled,
        true,
        "the remembered done choice turns Show done on",
      );
      assert.equal(
        readScopedHistorySwitch(shown.page, shownItems.element, "closed").enabled,
        false,
        "the closed choice is still off and independent",
      );
      assert.deepEqual(
        shown.revealedRows(shownTasks.element).map((row) => row.id),
        ["task-2"],
        "Show done reveals the done task alone",
      );
      const doneRow = shown.revealedRows(shownTasks.element)[0]!;
      assert.equal(doneRow.title, "Sign off the brief");
      assert.equal(doneRow.detailHref, "/tasks/task-2");
      assert.equal(doneRow.editHref, "/tasks/task-2/edit");
      assert.ok(doneRow.text.includes("Done"), "the revealed task keeps its Done badge");
      assert.equal(doneRow.finished.day, "2026-12-17", "the finish date is a semantic day");
      assert.ok(doneRow.finished.text.includes("Thu 17 Dec 2026"), "the finish date reads readably");
      assert.deepEqual(
        shownItems.rows.map((row) => row.title),
        ["Access question"],
        "the closed item is untouched by the done choice",
      );
      assert.deepEqual(shown.revealedRows(shownItems.element), []);
      const donePeriods = periodsOf(
        shown.page,
        shownTasks.element,
        shown.revealedRows(shownTasks.element),
      );
      assert.deepEqual(donePeriods.map((period) => period.period), ["this-week"], "17 December 2026 is This week");
      assert.ok(donePeriods[0]!.summary.includes("This week"), "the period bar names This week");

      // Activate Show closed with its own fields and keep both remembered
      // choices on the reload: each family reveals its own history.
      const closedPosted = await send(app.origin, {
        method: "POST",
        path: closedSwitch.formAction,
        form: closedSwitch.fields,
      });
      assert.equal(closedPosted.status, 303);
      assert.equal(closedPosted.headers["location"], "/projects/project-1");
      const closedCookie = cookieOf(closedPosted);
      assert.equal(closedCookie, "devmesh_show_closed=1");
      const both = await send(app.origin, {
        path: "/projects/project-1",
        cookie: `${doneCookie}; ${closedCookie}`,
      });
      const bothRead = readRecord(both.body);
      const bothWork = bothRead.section("Work");
      const bothItems = bothRead.group(bothWork.element, "Work items");
      assert.deepEqual(
        bothRead.revealedRows(bothItems.element).map((row) => row.id),
        ["item-2"],
        "Show closed reveals the closed item alone",
      );
      const closedRow = bothRead.revealedRows(bothItems.element)[0]!;
      assert.equal(closedRow.title, "Sign-off decision");
      assert.equal(closedRow.detailHref, "/items/item-2");
      assert.equal(closedRow.editHref, "/items/item-2/edit");
      assert.ok(closedRow.text.includes("Closed"), "the revealed item keeps its Closed badge");
      assert.equal(closedRow.finished.day, "2026-12-10", "the closing date is a semantic day");
      assert.ok(closedRow.finished.text.includes("Thu 10 Dec 2026"), "the closing date reads readably");
      const closedPeriods = periodsOf(
        bothRead.page,
        bothItems.element,
        bothRead.revealedRows(bothItems.element),
      );
      assert.deepEqual(closedPeriods.map((period) => period.period), ["last-week"], "10 December 2026 is Last week");
      assert.ok(closedPeriods[0]!.summary.includes("Last week"), "the period bar names Last week");
      assert.deepEqual(
        bothRead.revealedRows(bothRead.group(bothWork.element, "Tasks").element).map((row) => row.id),
        ["task-2"],
        "the done task stays revealed beside the closed one",
      );

      // The tally reads the complete selection at every stage, unchanged.
      for (const body of [initial.body, doneShown.body, both.body]) {
        assert.deepEqual(tallyOf(body), {
          counts: [1, 0, 0, 1],
          labels: ["Open", "In progress", "Waiting", "Done"],
          openItems: "1 open work item",
        });
      }
    } finally {
      await app.close();
    }
  });

  it("D2: keeps both headings for undated legacy finished records and shows each under Earlier", async () => {
    const directory = await seeded(
      documentOf(
        { id: "project-2", engagementId: "engagement-1", name: "Legacy project", objectives: "", status: "planned" },
        [taskDoc("task-2", "Legacy done task", "done", "project-2")],
        [itemDoc("item-2", "Legacy closed item", "closed", "project-2")],
      ),
    );
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const initial = await send(app.origin, { path: "/projects/project-2" });
      assert.equal(initial.status, 200);
      const record = readRecord(initial.body);
      const work = record.section("Work");
      // Neither family has an active record, yet both headings and both counted
      // switches stay so the remembered choice is preserved at zero active rows.
      assert.deepEqual(record.groups(work.element).map((group) => group.title), ["Tasks", "Work items"]);
      const tasks = record.group(work.element, "Tasks");
      const items = record.group(work.element, "Work items");
      assert.deepEqual(tasks.rows, [], "no active task is listed");
      assert.deepEqual(items.rows, [], "no active item is listed");
      assert.equal(readScopedHistorySwitch(record.page, tasks.element, "done").label, "Show done 1");
      assert.equal(readScopedHistorySwitch(record.page, items.element, "closed").label, "Show closed 1");

      // Turning both on reveals each undated record in its own family's open
      // Earlier group, with both destinations and the named missing date.
      const shown = await send(app.origin, {
        path: "/projects/project-2",
        cookie: "devmesh_show_done=1; devmesh_show_closed=1",
      });
      const shownRead = readRecord(shown.body);
      const shownWork = shownRead.section("Work");
      const shownTasks = shownRead.group(shownWork.element, "Tasks");
      const shownItems = shownRead.group(shownWork.element, "Work items");
      const donePeriods = periodsOf(
        shownRead.page,
        shownTasks.element,
        shownRead.revealedRows(shownTasks.element),
      );
      assert.deepEqual(
        donePeriods.map((period) => [period.period, period.open]),
        [["earlier", true]],
        "the undated done task opens its sole Earlier group",
      );
      const closedPeriods = periodsOf(
        shownRead.page,
        shownItems.element,
        shownRead.revealedRows(shownItems.element),
      );
      assert.deepEqual(
        closedPeriods.map((period) => [period.period, period.open]),
        [["earlier", true]],
        "the undated closed item opens its sole Earlier group",
      );
      assert.deepEqual(donePeriods[0]!.rows.map((row) => row.id), ["task-2"]);
      assert.deepEqual(closedPeriods[0]!.rows.map((row) => row.id), ["item-2"]);
      const doneRow = donePeriods[0]!.rows[0]!;
      assert.deepEqual([doneRow.detailHref, doneRow.editHref], ["/tasks/task-2", "/tasks/task-2/edit"]);
      const closedRow = closedPeriods[0]!.rows[0]!;
      assert.deepEqual([closedRow.detailHref, closedRow.editHref], ["/items/item-2", "/items/item-2/edit"]);
      assert.equal(doneRow.finished.text, "Finish date not recorded", "an undated done task names its missing finish date");
      assert.equal(doneRow.finished.day, "", "no completion time element is invented");
      assert.equal(closedRow.finished.text, "Closing date not recorded", "an undated closed item names its missing closing date");
      assert.equal(closedRow.finished.day, "", "no completion time element is invented");
    } finally {
      await app.close();
    }
  });

  it("omits empty families, excludes sibling and archived work, and escapes stored text", async () => {
    const hostile = `Fix <script>alert(1)</script> & "quotes"`;
    const directory = await seeded({
      schemaVersion: 6,
      clients: [CLIENT],
      engagements: [ENGAGEMENT, SIBLING_ENGAGEMENT],
      projects: [
        { id: "project-1", engagementId: "engagement-1", name: "Alpha <b>bold</b>", objectives: "", status: "planned" },
        { id: "project-3", engagementId: "engagement-1", name: "Sibling project", objectives: "", status: "planned" },
        { id: "project-4", engagementId: "engagement-2", name: "Empty project", objectives: "", status: "planned" },
      ],
      tasks: [
        taskDoc("task-1", "Open project task", "open", "project-1"),
        taskDoc("task-2", hostile, "done", "project-1", { finishedOn: "2026-12-17" }),
        taskDoc("task-3", "Archived done task", "done", "project-1", { finishedOn: "2026-12-16", archived: true }),
        {
          ...taskDoc("task-4", "Sibling project task", "done", "project-3", { finishedOn: "2026-12-17" }),
        },
        {
          ...taskDoc("task-5", "Sibling project open task", "open", "project-3"),
        },
      ],
      items: [],
      meetings: [],
      activity: [],
      nextActivityId: 1,
      transcripts: [],
      nextIds: { clients: 2, engagements: 3, projects: 10, tasks: 10, items: 1, meetings: 1 },
    });
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const initial = await send(app.origin, { path: "/projects/project-1" });
      assert.equal(initial.status, 200);
      const record = readRecord(initial.body);
      const work = record.section("Work");
      // Only the project's own eligible Tasks family is drawn: the family with
      // nothing eligible is omitted rather than heading an empty list.
      assert.deepEqual(record.groups(work.element).map((group) => group.title), ["Tasks"]);
      const tasks = record.group(work.element, "Tasks");
      assert.deepEqual(tasks.rows.map((row) => row.title), ["Open project task"]);
      assert.equal(readScopedHistorySwitch(record.page, tasks.element, "done").label, "Show done 1");
      assert.ok(!initial.body.includes("Sibling project task"), "a sibling project's work is never listed");
      assert.ok(!initial.body.includes("Archived done task"), "an archived record is never listed");

      const shown = await send(app.origin, {
        path: "/projects/project-1",
        cookie: "devmesh_show_done=1; devmesh_show_closed=1",
      });
      assert.ok(!shown.body.includes("Archived done task"), "the archived task stays out of the revealed history");
      assert.ok(!shown.body.includes("Sibling project task"), "the sibling task stays out of the revealed history");
      const shownRead = readRecord(shown.body);
      const shownWork = shownRead.section("Work");
      assert.deepEqual(
        shownRead.revealedRows(shownWork.element).map((row) => row.id),
        ["task-2"],
        "only the project's own finished task is revealed",
      );
      // Raw HTML checks: stored text is escaped wherever it lands, and no
      // literal markup from a record reaches the document.
      assert.ok(!shown.body.includes("<script>alert(1)</script>"), "the stored script tag never reaches the raw HTML");
      assert.ok(shown.body.includes("Fix &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;"));
      assert.ok(!shown.body.includes("<b>bold</b>"), "the project name is escaped in the shell title");
      assert.ok(shown.body.includes("Alpha &lt;b&gt;bold&lt;/b&gt;"));
      const edit = readRecord(shown.body).revealedRows(shownWork.element)[0]?.editHref;
      assert.equal(edit, "/tasks/task-2/edit", "the revealed row keeps its edit destination despite the hostile title");

      // A project with no eligible record at all keeps its one empty sentence
      // and draws no switch.
      const empty = await send(app.origin, { path: "/projects/project-4" });
      assert.equal(empty.status, 200);
      const emptyRead = readRecord(empty.body);
      const emptyWork = emptyRead.section("Work");
      assert.deepEqual(emptyRead.groups(emptyWork.element), [], "an empty project draws no family heading");
      assert.ok(
        emptyWork.text.includes("No tasks or work items recorded yet."),
        "an empty project states the one sentence",
      );
      assert.equal(empty.body.split("No tasks or work items recorded yet.").length - 1, 1, "the sentence appears once");
      assert.equal(emptyRead.page.withAttr("data-history-switch").length, 0, "an empty project draws no switch");
    } finally {
      await app.close();
    }
  });
});
