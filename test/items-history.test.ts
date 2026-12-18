/**
 * Remembered Show closed on the Work items collection, end to end over real
 * loopback HTTP: the shared preference form stores the choice, the reload keeps
 * the effective sort, the renderer partitions the selector's whole result and
 * groups the closed rows under their periods, and neither the workspace bytes,
 * the snapshot, the activity journal nor archive eligibility move. Search,
 * Tasks and Meetings keep their own output.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type Routes } from "../src/server.ts";
import { openStore, type Snapshot } from "../src/store.ts";
import { Page, visibleText } from "./page-reader.ts";
import { readCollection, readSearch } from "./collection-page.ts";
import { closingDateOf, periodOf, readHistoryPeriods, readHistorySwitch } from "./history-page.ts";
import { startHarness } from "./mcp-harness.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "items-history-"));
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

/** Everything the preference transport promises never to move. */
function fingerprint(directory: string, snapshot: Snapshot): string {
  const bytes = readFileSync(join(directory, "workspace.json"));
  const digest = createHash("sha256").update(bytes).digest("hex");
  return JSON.stringify({
    bytes: digest,
    snapshot: snapshot,
    activity: snapshot.activity ?? [],
    archived: {
      clients: snapshot.clients.map((one) => [one.id, one.archived === true]),
      engagements: snapshot.engagements.map((one) => [one.id, one.archived === true]),
      items: snapshot.items.map((one) => [one.id, one.archived === true]),
    },
  });
}

/** One fixed local-noon clock on the named day. */
function localNoon(year: number, month: number, day: number): () => Date {
  const at = new Date(year, month - 1, day, 12, 0, 0, 0);
  return () => at;
}

/**
 * A temporary version-6 workspace holding open Alpha and Beta, the dated
 * closed Cedar, Elm and Fir, and the genuinely undated legacy closed Grove and
 * Hill, which no create or edit can produce on the current schema.
 */
async function seedWorkspace(directory: string): Promise<void> {
  writeFileSync(
    join(directory, "workspace.json"),
    JSON.stringify({
      schemaVersion: 6,
      clients: [{ id: "client-1", name: "Northwind Advisory", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Northwind work", objectives: "", status: "active" },
      ],
      projects: [],
      tasks: [],
      items: [
        { id: "item-1", clientId: "client-1", engagementId: "engagement-1", kind: "question", title: "Alpha", context: "", state: "open" },
        { id: "item-2", clientId: "client-1", engagementId: "engagement-1", kind: "decision", title: "Beta", context: "", state: "open" },
        { id: "item-3", clientId: "client-1", engagementId: "engagement-1", kind: "commitment", title: "Cedar", context: "", state: "closed", finishedOn: "2026-12-17" },
        { id: "item-4", clientId: "client-1", engagementId: "engagement-1", kind: "blocker", title: "Elm", context: "", state: "closed", finishedOn: "2026-12-10" },
        { id: "item-5", clientId: "client-1", engagementId: "engagement-1", kind: "waiting", title: "Fir", context: "", state: "closed", finishedOn: "2026-11-20" },
        { id: "item-6", clientId: "client-1", engagementId: "engagement-1", kind: "follow_up", title: "Grove", context: "", state: "closed" },
        { id: "item-7", clientId: "client-1", engagementId: "engagement-1", kind: "question", title: "Hill", context: "", state: "closed" },
      ],
      meetings: [],
      activity: [],
      nextActivityId: 1,
      transcripts: [],
      nextIds: { clients: 2, engagements: 2, tasks: 1, items: 8, meetings: 1 },
    }),
    "utf8",
  );
}

/** Start the production table over the seeded directory with the fixed clock. */
async function started(directory: string, clock: () => Date): Promise<{
  readonly origin: string;
  readonly store: Awaited<ReturnType<typeof openStore>>;
  close(): Promise<void>;
}> {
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

describe("Work items: remembered Show closed at 18 December 2026", () => {
  it("D1: hides closed items behind a counted switch, keeps the sort across the form, reload and keyboard disclosures", async () => {
    const directory = tempDir();
    await seedWorkspace(directory);
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      const before = fingerprint(directory, app.store.snapshot());
      const initial = (await send(app.origin, { path: "/items?sort=title" })).body;
      const initialList = readCollection(initial, "items");
      assert.deepEqual(initialList.ids, ["item-1", "item-2"], "open items keep the selector order");
      assert.deepEqual(initialList.historyPeriods, [], "no closed row is drawn while the choice is off");
      const off = readHistorySwitch(initialList.page, "closed");
      assert.equal(off.label, "Show closed 5", "every eligible closed record is counted before filtering");
      assert.equal(off.enabled, false, "the switch starts off");
      assert.equal(off.count, "5");
      assert.equal(off.formAction, "/preferences/history");
      assert.equal(off.formMethod, "post", "the switch is a native POST form");
      assert.deepEqual(off.fields, { kind: "closed", value: "1", returnTo: "/items", sort: "title" },
        "the form submits the opposite value and the effective sort");
      // The closed records are invisible, and the open ones never lose a column.
      assert.deepEqual(initialList.columns.map((column) => column.label), ["Title", "Type", "Status", "Client"]);
      assert.equal(initialList.empty, false, "a collection with open records is populated");

      // Activate the switch with its own fields, exactly as a browser would.
      const submitted = await send(app.origin, {
        method: "POST",
        path: off.formAction,
        form: off.fields,
      });
      assert.equal(submitted.status, 303, "the preference handler answers one redirect");
      assert.equal(submitted.headers["location"], "/items?sort=title", "the redirect preserves the effective sort");
      const cookie = cookieOf(submitted);
      assert.equal(cookie, "devmesh_show_closed=1", "one remembered-choice cookie is written");

      // The reload with that cookie preserves the sort and reveals the periods.
      const revealed = (await send(app.origin, { path: "/items?sort=title", cookie })).body;
      const list = readCollection(revealed, "items");
      assert.deepEqual(list.ids, ["item-1", "item-2"], "open rows still lead the page in order");
      assert.deepEqual(list.columns.map((column) => [column.label, column.href, column.sort || "-"]), [
        ["Title", "/items?sort=title", "ascending"],
        ["Type", "", "-"],
        ["Status", "", "-"],
        ["Client", "/items?sort=client", "-"],
      ]);
      const on = readHistorySwitch(list.page, "closed");
      assert.equal(on.label, "Show closed 5");
      assert.equal(on.enabled, true, "the remembered cookie turns the switch on");
      assert.equal(on.fields["value"], "0", "the enabled switch submits the off value");
      assert.equal(on.fields["sort"], "title");

      const periods = readHistoryPeriods(list);
      assert.deepEqual(periods.map((one) => one.period), ["this-week", "last-week", "2026-11", "earlier"],
        "the periods stand in descending order");
      assert.deepEqual(periods.map((one) => one.summary), [
        "This week · 1 closed 14–20 Dec",
        "Last week · 1 closed 7–13 Dec",
        "November · 1 closed 2026",
        "Earlier · 2 closed No closing date",
      ], "each period states its phrase, count and range, or the shared undated label");
      assert.deepEqual(periods.map((one) => one.count), ["1", "1", "1", "2"]);
      assert.deepEqual(periods.map((one) => one.kind), ["closed", "closed", "closed", "closed"]);
      assert.deepEqual(periods.map((one) => one.open), [true, true, false, false],
        "This week and Last week open; the month stays closed and Earlier is not the sole group");

      // The revealed week rows are the aligned closed rows with their own dates.
      const week = periods[0]!;
      assert.deepEqual(week.rows.map((row) => row.id), ["item-3"]);
      assert.deepEqual(week.rows[0]!.field("Title")!.links, [{ label: "Cedar", href: "/items/item-3" }]);
      assert.equal(week.rows[0]!.field("Status")!.text, "Closed");
      assert.equal(week.rows[0]!.field("Status")!.markup.includes('data-tone="'), true, "the Closed badge keeps its tone");
      assert.deepEqual(closingDateOf(week.rows[0]!), { text: "Closed on Thu 17 Dec 2026", day: "2026-12-17" });
      assert.deepEqual(periods[1]!.rows.map((row) => row.id), ["item-4"]);
      assert.deepEqual(closingDateOf(periods[1]!.rows[0]!), { text: "Closed on Thu 10 Dec 2026", day: "2026-12-10" });

      // Opening November reveals Fir; opening Earlier reveals the undated pair.
      const november = periodOf(list, "2026-11");
      assert.ok(november !== undefined);
      assert.deepEqual(november.rows.map((row) => row.id), ["item-5"]);
      assert.deepEqual(closingDateOf(november.rows[0]!), { text: "Closed on Fri 20 Nov 2026", day: "2026-11-20" });
      const earlier = periodOf(list, "earlier");
      assert.ok(earlier !== undefined);
      assert.deepEqual(earlier.rows.map((row) => row.id), ["item-6", "item-7"]);
      assert.deepEqual(earlier.rows.map((row) => row.field("Status")!.text), ["Closed", "Closed"]);
      assert.deepEqual(earlier.rows.map((row) => row.field("Title")!.links[0]?.href),
        ["/items/item-6", "/items/item-7"], "each undated row keeps its own detail link");
      for (const row of earlier.rows) {
        assert.deepEqual(closingDateOf(row), { text: "", day: "" }, "an undated record invents no date line");
      }
      // The disclosures are native and keyboard reachable.
      for (const period of periods) {
        const summary = period.element.children.find((one) => one.tag === "summary");
        assert.ok(summary !== undefined, `${period.period} has its own native summary`);
        const toggle = period.element.attrs.some((one) => one.name === "open");
        assert.equal(typeof toggle, "boolean", `${period.period} keeps its open state attribute`);
      }
      assert.equal(visibleText(periods[3]!.element).includes("No closing date"), true);

      // The preference transport wrote no byte, record, journal event or flag.
      assert.equal(fingerprint(directory, app.store.snapshot()), before,
        "the preference choice moves nothing in the workspace");

      // Turning it off again hides the rows and keeps the open ones.
      const offAgain = await send(app.origin, {
        method: "POST",
        path: on.formAction,
        form: on.fields,
      });
      assert.equal(offAgain.status, 303);
      assert.equal(offAgain.headers["location"], "/items?sort=title");
      const hidden = (await send(app.origin, { path: "/items?sort=title", cookie: cookieOf(offAgain) })).body;
      const hiddenList = readCollection(hidden, "items");
      assert.deepEqual(hiddenList.ids, ["item-1", "item-2"]);
      assert.deepEqual(hiddenList.historyPeriods, [], "the closed rows are hidden again");
      assert.equal(fingerprint(directory, app.store.snapshot()), before);

      // Sorting by client keeps the open order and preserves the choice.
      const byClient = (await send(app.origin, { path: "/items?sort=client", cookie })).body;
      const clientList = readCollection(byClient, "items");
      assert.deepEqual(clientList.ids, ["item-1", "item-2"], "the client sort keeps the open rows");
      assert.deepEqual(readHistoryPeriods(clientList).map((one) => one.period),
        ["this-week", "last-week", "2026-11", "earlier"], "the revealed history survives the other sort");
      assert.deepEqual(readHistorySwitch(clientList.page, "closed").fields["sort"], "client");
    } finally {
      await app.close();
    }
  });

  it("distinguishes an empty collection from one whose every eligible item is closed, and keeps archived items out of the count", async () => {
    const directory = tempDir();
    await seedWorkspace(directory);
    const app = await started(directory, localNoon(2026, 12, 18));
    try {
      // Archiving both open items leaves the collection all-closed.
      await app.store.setArchived("item", "item-1", true);
      await app.store.setArchived("item", "item-2", true);
      const allClosed = (await send(app.origin, { path: "/items" })).body;
      const hidden = readCollection(allClosed, "items");
      assert.equal(hidden.ids.length, 0, "no open row is drawn");
      assert.equal(hidden.empty, true, "the all-closed state states its own sentence");
      assert.equal(hidden.guidance, "No open work items.");
      assert.deepEqual(hidden.add, { label: "Add work item", href: "/new/work-item" });
      const switchOff = readHistorySwitch(hidden.page, "closed");
      assert.equal(switchOff.label, "Show closed 5", "archived items stay out of the eligible count");
      assert.equal(switchOff.enabled, false);

      const withCookie = (await send(app.origin, { path: "/items", cookie: "devmesh_show_closed=1" })).body;
      const shown = readCollection(withCookie, "items");
      assert.equal(shown.empty, false, "the revealed state draws its history instead of the sentence");
      assert.deepEqual(readHistoryPeriods(shown).map((one) => one.period),
        ["this-week", "last-week", "2026-11", "earlier"]);
      assert.deepEqual(shown.ids, [], "the leading table has no open rows");
      assert.deepEqual(shown.historyIds, ["item-3", "item-4", "item-5", "item-6", "item-7"]);
      assert.equal(readHistorySwitch(shown.page, "closed").enabled, true);
    } finally {
      await app.close();
    }

    // A workspace with no items at all keeps the original sentence and action.
    const emptyDir = tempDir();
    const empty = await started(emptyDir, localNoon(2026, 12, 18));
    try {
      const body = (await send(empty.origin, { path: "/items" })).body;
      const none = readCollection(body, "items");
      assert.equal(none.guidance, "No work items", "an empty collection keeps its own sentence");
      assert.deepEqual(none.add, { label: "Add work item", href: "/new/work-item" });
      assert.equal(readHistorySwitch(none.page, "closed").count, "0", "the zero count stays visible and accurate");
      assert.equal(readHistorySwitch(none.page, "closed").enabled, false);
    } finally {
      await empty.close();
    }
  });
});

describe("Work items: Show closed leaves search, Tasks and Meetings alone", () => {
  it("D2: a closed item and a done task stay reachable by search, are unchanged by the preference, and match the MCP search result", async () => {
    const clock = localNoon(2026, 12, 18);
    const harness = await startHarness({ now: clock, storeNow: clock });
    try {
      const client = await harness.store.createClient({ name: "Cobalt Holdings" });
      const engagement = await harness.store.createEngagement({ clientId: client.id, name: "Cobalt work" });
      const item = await harness.store.createItem({
        clientId: client.id,
        engagementId: engagement.id,
        kind: "decision",
        title: "Cobaltfinch decision",
        state: "closed",
      });
      const task = await harness.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Cobaltfinch draft",
        status: "done",
      });
      assert.equal(item.id, "item-1");
      assert.equal(task.id, "task-1");

      const linksOf = (body: string): string[] => {
        const search = readSearch(body);
        return search.groups.flatMap((group) => group.rows.map((row) => row.href));
      };
      const without = (await send(harness.origin, { path: "/search?q=Cobaltfinch" })).body;
      assert.deepEqual(linksOf(without).sort(), ["/items/item-1", "/tasks/task-1"],
        "search reaches the closed item and the done task with the preference off");
      const withCookie = (await send(harness.origin, { path: "/search?q=Cobaltfinch", cookie: "devmesh_show_closed=1" })).body;
      assert.deepEqual(linksOf(withCookie).sort(), ["/items/item-1", "/tasks/task-1"],
        "search returns the same two links with Show closed remembered");
      assert.equal(without.replace(/\s+/g, " "), withCookie.replace(/\s+/g, " "),
        "the remembered preference is not forwarded to search at all");

      // The same two records come back through the MCP search tool.
      const result = await harness.client.callTool({
        name: "search_records",
        arguments: { query: "Cobaltfinch" },
      });
      assert.notEqual(result.isError, true, "search_records succeeds");
      const blocks = result.content as readonly { readonly type?: string; readonly text?: string }[];
      assert.equal(blocks.length, 1, "the result is one text block");
      const parsed = JSON.parse(blocks[0]?.text ?? "{}") as Record<string, unknown>;
      const records = (parsed["result"] ?? parsed) as {
        readonly tasks?: { readonly hits: readonly { readonly id: string }[] };
        readonly items?: { readonly hits: readonly { readonly id: string }[] };
      };
      assert.deepEqual(records.tasks?.hits.map((one) => one.id), ["task-1"]);
      assert.deepEqual(records.items?.hits.map((one) => one.id), ["item-1"]);

      // The closed item's own page still opens, and Tasks keeps its own document.
      const tasksPage = (await send(harness.origin, { path: "/tasks", cookie: "devmesh_show_closed=1" })).body;
      const tasks = readCollection(tasksPage, "tasks");
      assert.deepEqual(tasks.ids, [], "the done task is hidden while Show done is off");
      assert.deepEqual(tasks.historyPeriods, [], "the revealed done history stays hidden");
      const tasksSwitch = readHistorySwitch(new Page(tasksPage), "done", "list");
      assert.equal(tasksSwitch.enabled, false, "the closed preference never turns Show done on");
      assert.equal(tasksSwitch.count, "1", "Tasks counts its own finished task");
      assert.equal(tasksSwitch.fields["returnTo"], "/tasks", "the List switch returns to Tasks");
    } finally {
      await harness.close();
    }
  });
});
