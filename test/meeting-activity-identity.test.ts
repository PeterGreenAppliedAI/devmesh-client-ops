/**
 * The same numbered meeting heading from Home's Recent activity into the meeting
 * detail header: a shared compact comparison of exact stored titles across the
 * visible workspace, whatever their dates, so a collision is identified before
 * opening it and after a direct navigation, an edit and a disclosed earlier
 * event.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { meetingHeadings } from "../src/meeting-labels.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { readHome, homeField, homeText, homeKind, homeIcon, type HomeRow } from "./home-groups.ts";
import { readRecord } from "./record-page.ts";
import { readForm } from "./form-page.ts";
import { readCollection } from "./collection-page.ts";
import { visibleText } from "./page-reader.ts";
import { browserStyles, type BrowserPage } from "./browser-styles.ts";

const browserFixture = browserStyles();

const NOW = "2026-12-18T12:00:00.000Z";
const now = (): Date => new Date(NOW);

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly location: string;
}

function send(
  origin: string,
  path: string,
  options: { method?: string; form?: Readonly<Record<string, string>> } = {},
): Promise<Reply> {
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: new URL(origin).host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = origin;
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: new URL(origin).hostname, port: Number(new URL(origin).port), method, path, headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            location: String(response.headers.location ?? ""),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Open one seeded workspace document on a fresh temporary directory and serve it. */
async function serve(document: Record<string, unknown>): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "meeting-activity-identity-"));
  roots.push(dir);
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(document), "utf8");
  const store = await openStore(dir, { now });
  const routes = registerRoutes(store, { now });
  const server = await startServer({ store, port: 0, routes, now });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

function settings(): Record<string, unknown> {
  return { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" };
}

function client(id: string, name: string, archived = false): Record<string, unknown> {
  return {
    id,
    name,
    background: "",
    contacts: "",
    stakeholders: "",
    requirements: "",
    objectives: "",
    ...(archived ? { archived: true } : {}),
  };
}

function engagement(id: string, clientId: string, name: string, archived = false): Record<string, unknown> {
  return {
    id,
    clientId,
    name,
    objectives: "",
    status: "active",
    roundingRule: "quarter_hour",
    ...(archived ? { archived: true } : {}),
  };
}

function project(id: string, engagementId: string, name: string, archived = false): Record<string, unknown> {
  return {
    id,
    engagementId,
    name,
    objectives: "",
    status: "active",
    ...(archived ? { archived: true } : {}),
  };
}

function meeting(id: string, title: string, date: string, projectId?: string): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    ...(projectId === undefined ? {} : { projectId }),
    title,
    date,
    notes: "",
  };
}

function task(id: string, title: string): Record<string, unknown> {
  return {
    id,
    clientId: "client-1",
    engagementId: "engagement-1",
    title,
    status: "open",
    priority: "normal",
    owner: "",
    context: "",
  };
}

function event(
  id: number,
  at: string,
  action: string,
  targetKind: string,
  targetId: string,
): Record<string, unknown> {
  return { id, at, action, targetKind, targetId };
}

/** D1's workspace: Northwind Advisory client/engagement/project and meeting-7/8 with tied events 47 and 48. */
function d1Document(): Record<string, unknown> {
  return {
    schemaVersion: 7,
    clients: [client("client-1", "Northwind Advisory")],
    engagements: [engagement("engagement-1", "client-1", "Northwind Advisory")],
    projects: [project("project-1", "engagement-1", "Northwind Advisory")],
    tasks: [],
    items: [],
    meetings: [
      meeting("meeting-7", "Prepare the year-end review", "2027-01-14", "project-1"),
      meeting("meeting-8", "Prepare the year-end review", "2027-01-14", "project-1"),
    ],
    transcripts: [],
    activity: [
      event(47, NOW, "create", "meeting", "meeting-7"),
      event(48, NOW, "create", "meeting", "meeting-8"),
    ],
    nextActivityId: 49,
    settings: settings(),
    timeEntries: [],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, projects: 2, tasks: 1, items: 1, meetings: 9 },
  };
}

/** D2's workspace: meeting-7 and meeting-8 both titled Review on different dates, five visible events in order. */
function d2Document(): Record<string, unknown> {
  return {
    schemaVersion: 7,
    clients: [client("client-1", "Northwind Advisory")],
    engagements: [engagement("engagement-1", "client-1", "Northwind Advisory")],
    projects: [],
    tasks: [task("task-1", "First task"), task("task-2", "Second task"), task("task-3", "Third task")],
    items: [],
    meetings: [
      meeting("meeting-7", "Review", "2027-01-14"),
      meeting("meeting-8", "Review", "2027-01-15"),
    ],
    transcripts: [],
    activity: [
      event(41, "2026-12-18T11:40:00.000Z", "create", "meeting", "meeting-8"),
      event(42, "2026-12-18T11:41:00.000Z", "create", "task", "task-1"),
      event(43, "2026-12-18T11:42:00.000Z", "create", "task", "task-2"),
      event(44, "2026-12-18T11:43:00.000Z", "create", "task", "task-3"),
      event(45, "2026-12-18T11:44:00.000Z", "create", "meeting", "meeting-7"),
    ],
    nextActivityId: 46,
    settings: settings(),
    timeEntries: [],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, projects: 1, tasks: 4, items: 1, meetings: 9 },
  };
}

function titlesOf(rows: readonly HomeRow[]): string[] {
  return rows.map((row) => homeText(row, "title"));
}

function hrefsOf(rows: readonly HomeRow[]): string[] {
  return rows.map((row) => homeField(row, "title").href);
}


/** The three numbered ancestry links of one Home activity row, in order. */
function ancestryLinks(row: HomeRow): { readonly text: string; readonly href: string }[] {
  const field = homeField(row, "ancestry");
  return field.element.children
    .filter((child) => child.tag === "a")
    .map((anchor) => ({ text: visibleText(anchor), href: anchor.href ?? "" }));
}

describe("meeting activity identity: D1 Home activity and detail header carry the same number", () => {
  it("D1: numbers the tied meeting creations and follows each link to its numbered detail header", async () => {
    const app = await serve(d1Document());
    try {
      const home = readHome((await send(app.origin, "/")).body);
      const rows = home.activityRows;
      assert.deepEqual(titlesOf(rows), [
        "Prepare the year-end review (Meeting #8)",
        "Prepare the year-end review (Meeting #7)",
      ], "Recent activity leads with the higher event id first and numbers both meetings");
      assert.deepEqual(hrefsOf(rows), ["/meetings/meeting-8", "/meetings/meeting-7"], "each row links its own meeting");
      assert.deepEqual(rows.map((row) => row.id), ["48", "47"], "the rows keep their distinct journal ids");
      for (const row of rows) {
        assert.equal(homeText(row, "meta"), "Created \u00b7 just now", "the age is measured against the request instant");
        assert.equal(homeKind(row), "meeting", "the row keeps its meeting kind tile");
        assert.equal(homeIcon(row), "meeting", "the row keeps its meeting glyph");
        assert.deepEqual(
          ancestryLinks(row).map((link) => link.text),
          [
            "Northwind Advisory (Client #1)",
            "Northwind Advisory (Engagement #1)",
            "Northwind Advisory (Project #1)",
          ],
          "the ancestry names every coincident level with its number",
        );
        assert.deepEqual(
          ancestryLinks(row).map((link) => link.href),
          ["/clients/client-1", "/engagements/engagement-1", "/projects/project-1"],
          "each ancestry link reaches its own record",
        );
      }

      for (const [id, label] of [
        ["meeting-8", "Prepare the year-end review (Meeting #8)"],
        ["meeting-7", "Prepare the year-end review (Meeting #7)"],
      ] as const) {
        const reply = await send(app.origin, `/meetings/${id}`);
        assert.equal(reply.status, 200, `${id} opens`);
        const record = readRecord(reply.body);
        assert.equal(record.title(), label, `${id}: the one heading carries the meeting number`);
        assert.equal(record.fact("Date").text, "Thu 14 Jan 2027", `${id}: the readable date`);
        assert.equal(record.fact("Date").datetime, "2027-01-14", `${id}: the stored date`);
        assert.deepEqual(record.edit(), { label: "Edit meeting", href: `/meetings/${id}/edit` },
          `${id}: Edit meeting stays scoped to that meeting`);
        const sources = record.section("Sources");
        assert.ok(sources !== undefined, `${id}: the Sources panel is drawn`);
        assert.deepEqual(sources!.actions, [{ label: "Import transcript", href: `/meetings/${id}/transcripts/import` }],
          `${id}: Import transcript stays scoped to that meeting`);
        assert.ok(!record.hasSection("Notes"), `${id}: an empty meeting shows no Notes heading`);
      }

      const list = readCollection((await send(app.origin, "/meetings")).body, "meetings");
      assert.deepEqual(list.ids, ["meeting-8", "meeting-7"]);
      assert.deepEqual(
        list.rows.map((row) => [row.title, row.href]),
        [
          ["Prepare the year-end review (Meeting #8) \u00b7 Northwind Advisory (Project #1)", "/meetings/meeting-8"],
          ["Prepare the year-end review (Meeting #7) \u00b7 Northwind Advisory (Project #1)", "/meetings/meeting-7"],
        ],
        "the Meetings list keeps its dated parent-qualified labels",
      );
      const panel = readRecord((await send(app.origin, "/projects/project-1")).body).section("Meetings");
      assert.ok(panel !== undefined, "the project panel is drawn");
      assert.deepEqual(panel!.rows.map((row) => row.title), [
        "Prepare the year-end review (Meeting #8) \u00b7 Northwind Advisory (Project #1)",
        "Prepare the year-end review (Meeting #7) \u00b7 Northwind Advisory (Project #1)",
      ], "the project panel keeps its own dated labels matching the list");
    } finally {
      await app.close();
    }
  });
});

describe("meeting activity identity: D2 refused edit, retry and disclosed creation", () => {
  it("D2: refuses an impossible date, completes the edit and keeps the earlier creation disclosed", async () => {
    const app = await serve(d2Document());
    try {
      const before = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(titlesOf(before.activityRows), [
        "Review (Meeting #7)",
        "Third task",
        "Second task",
        "First task",
        "Review (Meeting #8)",
      ], "the five visible events newest first");
      assert.equal(before.activityRows.length, 5, "five leading rows");
      assert.equal(before.earlierActivityRows.length, 0, "no earlier events yet");
      assert.ok(homeText(before.activityRows[0]!, "meta").startsWith("Created \u00b7 "), "the newest creation is marked Created");

      const formReply = await send(app.origin, "/meetings/meeting-8/edit");
      assert.equal(formReply.status, 200, "the edit form opens");
      const form = readForm(formReply.body);
      assert.equal(form.value("title"), "Review", "the form starts from the stored title");
      assert.equal(form.value("date"), "2027-01-15", "the form starts from the stored date");
      const submitted = { ...form.values, title: "Review", date: "2027-02-29", notes: "Approved" };
      const refused = await send(app.origin, form.action, { method: "POST", form: submitted });
      assert.equal(refused.status, 400, "an impossible date is refused");
      const corrected = readForm(refused.body);
      assert.equal(corrected.action, form.action, "the refused form posts back to the same meeting edit");
      assert.equal(corrected.alert, "Enter a valid date for date", "the alert names the invalid date control");
      assert.equal(corrected.value("title"), "Review", "the raw title is retained");
      assert.equal(corrected.value("date"), "2027-02-29", "the submitted invalid date is retained");
      assert.equal(corrected.value("notes"), "Approved", "the submitted notes are retained");
      const refusedHome = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(titlesOf(refusedHome.activityRows), titlesOf(before.activityRows), "a refused edit records no event");
      assert.equal(refusedHome.activityRows.length, 5, "the journal stays at five events");

      const retryValues = { ...corrected.values, date: "2027-01-15" };
      const saved = await send(app.origin, corrected.action, { method: "POST", form: retryValues });
      assert.equal(saved.status, 303, "the corrected edit redirects");
      assert.equal(saved.location, "/meetings/meeting-8", "to the edited meeting");
      const detail = readRecord((await send(app.origin, saved.location)).body);
      assert.equal(detail.title(), "Review (Meeting #8)", "the header keeps the numbered heading");
      assert.ok(detail.section("Notes")?.text.includes("Approved") === true, "the notes show Approved");
      assert.equal(detail.fact("Date").datetime, "2027-01-15", "the corrected date is stored");

      const after = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(titlesOf(after.activityRows), [
        "Review (Meeting #8)",
        "Review (Meeting #7)",
        "Third task",
        "Second task",
        "First task",
      ], "the edit leads followed by the creation, each numbered");
      assert.ok(homeText(after.activityRows[0]!, "meta").startsWith("Changed notes \u00b7 "), "the notes edit is marked Changed notes");
      assert.ok(homeText(after.activityRows[1]!, "meta").startsWith("Created \u00b7 "), "the creation is marked Created");
      assert.deepEqual(after.activityRows.map((row) => row.id), ["46", "45", "44", "43", "42"],
        "the leading rows carry the edit event and the newest seeded events");
      assert.deepEqual(hrefsOf(after.activityRows), [
        "/meetings/meeting-8",
        "/meetings/meeting-7",
        "/tasks/task-3",
        "/tasks/task-2",
        "/tasks/task-1",
      ], "the rows link distinct targets");
      assert.equal(after.earlierSummary, "1 earlier event", "the original creation sits in one earlier event");
      assert.equal(after.earlierActivityRows.length, 1, "one disclosed row");
      assert.deepEqual(titlesOf(after.earlierActivityRows), ["Review (Meeting #8)"], "the disclosed creation is numbered");
      assert.deepEqual(hrefsOf(after.earlierActivityRows), ["/meetings/meeting-8"], "the disclosed creation links its meeting");
      assert.deepEqual(after.earlierActivityRows.map((row) => row.id), ["41"], "the disclosed row keeps its journal id");
      assert.ok(homeText(after.earlierActivityRows[0]!, "meta").startsWith("Created \u00b7 "), "the disclosed event is a creation");

      await browserFixture.withPage({ origin: app.origin, path: "/" }, { width: 1366, theme: "light" }, async (page: BrowserPage) => {
        const disclosure = page.locator('[data-panel="activity"] details');
        assert.equal(await disclosure.count(), 1, "the earlier-events disclosure is drawn");
        await disclosure.locator("summary").click();
        const link = page.locator('[data-panel="activity"] details a[href="/meetings/meeting-8"]');
        assert.equal(await link.count(), 1, "the creation link is revealed");
        assert.equal((await link.innerText()).trim(), "Review (Meeting #8)", "the revealed creation carries the number");
      });
    } finally {
      await app.close();
    }
  });
});

describe("meeting activity identity: visibility, archive and refresh", () => {
  it("qualifies only the visible namesakes and falls back to the stored title behind an archived ancestor", async () => {
    // Two same-title meetings: meeting-8 is a singleton under a namesake on the
    // archived engagement-2; archiving that engagement makes meeting-8 plain.
    const document = {
      schemaVersion: 7,
      clients: [client("client-1", "Northwind Advisory")],
      engagements: [
        engagement("engagement-1", "client-1", "Delivery"),
        engagement("engagement-2", "client-1", "Archived track"),
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [
        meeting("meeting-7", "Budget review", "2027-01-14"),
        { ...meeting("meeting-8", "Budget review", "2027-02-20"), engagementId: "engagement-2" },
      ],
      transcripts: [],
      activity: [
        event(31, "2026-12-18T11:00:00.000Z", "create", "meeting", "meeting-7"),
      ],
      nextActivityId: 32,
      settings: settings(),
      timeEntries: [],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 3, projects: 1, tasks: 1, items: 1, meetings: 9 },
    };
    const app = await serve(document);
    try {
      const homeBefore = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(titlesOf(homeBefore.activityRows), ["Budget review (Meeting #7)"],
        "the namesake in another engagement on a different date qualifies meeting-7");
      assert.equal(homeBefore.activityRows[0]!.id, "31", "the event id is the journal id, not the record id");
      assert.deepEqual(hrefsOf(homeBefore.activityRows), ["/meetings/meeting-7"], "the link reaches meeting-7");
      assert.equal(readRecord((await send(app.origin, "/meetings/meeting-7")).body).title(), "Budget review (Meeting #7)",
        "the direct detail GET carries the same number as Home");
      assert.equal(readRecord((await send(app.origin, "/meetings/meeting-8")).body).title(), "Budget review (Meeting #8)",
        "the namesake on another date carries its own number");

      await app.store.setArchived("engagement", "engagement-2", true);
      const homeArchived = readHome((await send(app.origin, "/")).body);
      const meetingRows = (rows: readonly HomeRow[]): string[] =>
        titlesOf(rows).filter((title) => title.startsWith("Budget review"));
      assert.deepEqual(meetingRows(homeArchived.activityRows), ["Budget review"],
        "the visible singleton becomes plain once its namesake is hidden");
      assert.equal(readRecord((await send(app.origin, "/meetings/meeting-7")).body).title(), "Budget review",
        "the detail header refreshes to the plain visible singleton");
      const inherited = readRecord((await send(app.origin, "/meetings/meeting-8")).body);
      assert.equal(inherited.title(), "Budget review", "a meeting hidden through an archived ancestor falls back to its stored title");
      assert.ok(inherited.fact("Status").text.includes("Archived"), "the inherited archive is stated in the header facts");
      assert.equal(inherited.management().notice.includes("archived ancestor"), true, "the management panel names the archived ancestor");

      await app.store.setArchived("engagement", "engagement-2", false);
      const homeRestored = readHome((await send(app.origin, "/")).body);
      assert.deepEqual(meetingRows(homeRestored.activityRows), ["Budget review (Meeting #7)"],
        "restoring the ancestor restores the qualification on a fresh GET");
      assert.equal(readRecord((await send(app.origin, "/meetings/meeting-7")).body).title(), "Budget review (Meeting #7)",
        "the detail heading is qualified again");
      assert.equal(readRecord((await send(app.origin, "/meetings/meeting-8")).body).title(), "Budget review (Meeting #8)",
        "and the namesake keeps its own number");
    } finally {
      await app.close();
    }
  });

  it("escapes a colliding title with HTML metacharacters exactly once in the feed and the heading", async () => {
    const tricky = "Plan <b>review</b> &amp; \"sync\"";
    const document = {
      schemaVersion: 7,
      clients: [client("client-1", "Northwind Advisory")],
      engagements: [engagement("engagement-1", "client-1", "Delivery")],
      projects: [],
      tasks: [],
      items: [],
      meetings: [
        meeting("meeting-7", tricky, "2027-01-14"),
        meeting("meeting-8", tricky, "2027-01-15"),
      ],
      transcripts: [],
      activity: [event(21, "2026-12-18T11:00:00.000Z", "create", "meeting", "meeting-7")],
      nextActivityId: 22,
      settings: settings(),
      timeEntries: [],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 2, projects: 1, tasks: 1, items: 1, meetings: 9 },
    };
    const app = await serve(document);
    try {
      const homeBody = (await send(app.origin, "/")).body;
      const row = readHome(homeBody).activityRows[0]!;
      assert.equal(homeText(row, "title"), `${tricky} (Meeting #7)`, "the visible title is decoded once");
      assert.ok(!homeBody.includes("<b>review</b>"), "no injected element survives in the feed");
      assert.ok(row.outer.includes("Plan &lt;b&gt;review&lt;/b&gt; &amp;amp; &quot;sync&quot; (Meeting #7)"),
        "the linked title is escaped exactly once: the stored ampersand entity stays literal text");

      const detail = await send(app.origin, "/meetings/meeting-7");
      const record = readRecord(detail.body);
      assert.equal(record.title(), `${tricky} (Meeting #7)`, "the heading decodes the title once");
      assert.ok(!detail.body.includes("<b>review</b>"), "no injected element reaches the detail page");
      assert.ok(record.heading().outer.includes("Plan &lt;b&gt;review&lt;/b&gt; &amp;amp; &quot;sync&quot; (Meeting #7)"),
        "the heading markup escapes the title once");
    } finally {
      await app.close();
    }
  });
});

describe("meeting activity identity: the compact heading helper", () => {
  it("compares exact stored titles across dates, ignores case differences and numbers only collisions", () => {
    const base = { clientId: "client-1", engagementId: "engagement-1", notes: "" };
    const meetings = [
      { ...base, id: "meeting-1", title: "Review", date: "2027-01-14" },
      { ...base, id: "meeting-2", title: "Review", date: "2027-01-15" },
      { ...base, id: "meeting-3", title: "review", date: "2027-01-14" },
      { ...base, id: "meeting-4", title: "Review the plan", date: "2027-01-14" },
      { ...base, id: "meeting-10", title: "Review the plan", date: "2027-02-01" },
    ];
    assert.deepEqual(
      [...meetingHeadings(meetings)],
      [
        ["meeting-1", "Review (Meeting #1)"],
        ["meeting-2", "Review (Meeting #2)"],
        ["meeting-3", "review"],
        ["meeting-4", "Review the plan (Meeting #4)"],
        ["meeting-10", "Review the plan (Meeting #10)"],
      ],
      "equal titles on different dates collide; a differing case is a distinct title; numbers come from the stored id",
    );
    assert.deepEqual([...meetingHeadings([{ ...base, id: "meeting-7", title: "Solo", date: "2027-01-14" }])],
      [["meeting-7", "Solo"]], "a singleton keeps its stored title");
    assert.deepEqual([...meetingHeadings([{ ...base, id: "meeting-5", title: "<b>Solo</b> & co", date: "2027-01-14" }])],
      [["meeting-5", "<b>Solo</b> & co"]], "the map carries plain unescaped text");
  });
});

/** One element's box and every text fragment's box inside it, and the clipping ancestors. */
interface Box { left: number; top: number; right: number; bottom: number; width: number; height: number; }
interface Geometry {
  readonly fragments: readonly Box[];
  readonly box: Box;
  readonly clips: readonly { readonly name: string; readonly box: Box }[];
  readonly viewportWidth: number;
  readonly scrollWidth: number;
}
const EPS = 0.5;
function draws(box: Box): boolean { return box.width > 0 && box.height > 0; }
function inside(inner: Box, outer: Box): boolean {
  return inner.left >= outer.left - EPS && inner.right <= outer.right + EPS && inner.top >= outer.top - EPS && inner.bottom <= outer.bottom + EPS;
}
function clears(first: Box, second: Box): boolean {
  return first.right <= second.left + EPS || first.left >= second.right - EPS || first.bottom <= second.top + EPS || first.top >= second.bottom + EPS;
}

async function measure(page: BrowserPage, selector: string): Promise<Geometry> {
  return await page.locator(selector).first().evaluate((element) => {
    interface B { left: number; top: number; right: number; bottom: number; width: number; height: number; }
    const boxOf = (rect: DOMRect): B => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
    const fragments: B[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if ((node.textContent ?? "").trim() === "") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of Array.from(range.getClientRects())) if (rect.width > 0 && rect.height > 0) fragments.push(boxOf(rect));
    }
    const clips: { name: string; box: B }[] = [];
    let index = 0;
    for (let ancestor: Element | null = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement, index += 1) {
      const style = getComputedStyle(ancestor);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const rect = ancestor.getBoundingClientRect();
      const left = rect.left + ancestor.clientLeft;
      const top = rect.top + ancestor.clientTop;
      clips.push({ name: `${ancestor.tagName.toLowerCase()}#${index}`, box: { left, top, right: left + ancestor.clientWidth, bottom: top + ancestor.clientHeight, width: ancestor.clientWidth, height: ancestor.clientHeight } });
    }
    return { fragments, box: boxOf(element.getBoundingClientRect()), clips, viewportWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth };
  });
}

describe("meeting activity identity: the numbered heading is readable at both widths and themes", () => {
  it("D1 layout: the feed link and the detail heading keep every number inside its container and the viewport", async () => {
    const app = await serve(d1Document());
    try {
      for (const route of [
        { path: "/", label: 'Prepare the year-end review (Meeting #8)', selector: '[data-panel="activity"] [data-list="initial"] li a[href="/meetings/meeting-8"]' },
        { path: "/meetings/meeting-8", label: "Prepare the year-end review (Meeting #8)", selector: '[data-record="summary"] h1' },
        { path: "/meetings/meeting-7", label: "Prepare the year-end review (Meeting #7)", selector: '[data-record="summary"] h1' },
      ]) {
        for (const width of [390, 1366] as const) {
          for (const theme of ["light", "dark"] as const) {
            const where = `${route.path} ${width}px ${theme}`;
            await browserFixture.withPage({ origin: app.origin, path: route.path }, { width, theme }, async (page: BrowserPage) => {
              const target = page.locator(route.selector);
              assert.equal(await target.count(), 1, `${where}: the numbered element is drawn once`);
              assert.equal((await target.innerText()).replace(/\s+/g, " ").trim(), route.label, `${where}: the visible text carries the number`);
              assert.ok(await target.evaluate((element) => getComputedStyle(element).visibility === "visible" && getComputedStyle(element).display !== "none"),
                `${where}: the element is shown`);
              const geometry = await measure(page, route.selector);
              assert.ok(geometry.scrollWidth <= geometry.viewportWidth + EPS, `${where}: the content fits the viewport width`);
              assert.ok(draws(geometry.box), `${where}: the element has nonzero bounds`);
              assert.ok(geometry.fragments.length > 0, `${where}: the text prints at least one fragment`);
              for (const fragment of geometry.fragments) {
                assert.ok(draws(fragment), `${where}: every text fragment has nonzero bounds`);
                assert.ok(inside(fragment, geometry.box), `${where}: every text fragment stays inside its own element`);
                assert.ok(fragment.left >= 0 && fragment.right <= geometry.viewportWidth + EPS, `${where}: every text fragment stays inside the viewport`);
                for (const clip of geometry.clips) {
                  assert.ok(inside(fragment, clip.box), `${where}: every text fragment stays inside the ${clip.name} clipping ancestor`);
                }
              }
              // The numbered heading must clear its own sibling actions.
              const actions = route.path === "/" ? '[data-panel="activity"] [data-list="initial"] li a[href="/meetings/meeting-8"]' : '[data-record="summary"] [data-record="edit"]';
              const actionBox = await page.locator(route.path === "/" ? '[data-panel="activity"] [data-list="initial"] li [data-field="meta"]' : '[data-record="summary"] > a').first().evaluate((element) => {
                const rect = element.getBoundingClientRect();
                return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
              });
              void actions;
              for (const fragment of geometry.fragments) {
                assert.ok(clears(fragment, actionBox), `${where}: every text fragment stays clear of the adjacent content`);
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
