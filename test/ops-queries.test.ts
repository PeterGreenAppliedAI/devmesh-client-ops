/**
 * The three read-only query operations over the real running web application:
 * `search_records`, `list_open_tasks` and `list_due_tasks`.
 *
 * Each scenario starts its own fixture (`test/mcp-harness.ts`): a temporary
 * on-disk store, the real loopback route table with a fixed local-noon clock of
 * 2026-12-18 and the SDK client connected to the child stdio bridge. Records
 * are seeded through the store so generated ids follow that workspace's own
 * creation order. Each operation is called over the SDK and its JSON text block
 * is compared with a direct `POST /api/ops` reply from the same origin. Task
 * membership and ordering are compared with the existing selectors on the same
 * committed snapshot, and the committed workspace and activity journal must
 * stay unchanged across reads.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { selectDueTasks } from "../src/dashboard.ts";
import { taskInScope, type BoardScope } from "../src/kanban.ts";
import { searchRecords } from "../src/ops-queries.ts";
import { selectWorkspaceRecords } from "../src/workspace-lists.ts";
import type { Snapshot } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

/** Fixed local-noon clock shared by every harness in this file. */
const NOON = (): Date => new Date(2026, 11, 18, 12);

const OPEN_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "waiting"]);

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

function list(value: unknown): readonly Json[] {
  return value as readonly Json[];
}

function ids(value: unknown): readonly string[] {
  return list(value).map((item) => item["id"] as string);
}

function one(value: unknown, id: string): Json {
  const found = list(value).find((item) => item["id"] === id);
  assert.ok(found !== undefined, `the group holds ${id}`);
  return found;
}

/** The one text block of an SDK tool result. */
function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

interface RawReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** POST one `{operation, arguments}` envelope with a matching Origin. */
function postJson(origin: string, payload: unknown): Promise<RawReply> {
  const url = new URL(origin);
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        method: "POST",
        path: "/api/ops",
        headers: { host: url.host, origin, "content-type": "application/json" },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: bytes.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function postOp(
  origin: string,
  operation: string,
  args: Record<string, unknown>,
): Promise<{ readonly status: number; readonly envelope: Json; readonly reply: RawReply }> {
  const reply = await postJson(origin, { operation, arguments: args });
  return { status: reply.status, envelope: obj(JSON.parse(reply.body)), reply };
}

/** Call one operation through the MCP session and parse its JSON text block. */
async function callJson(harness: McpHarness, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return JSON.parse(singleText(outcome));
}

/** Call one operation through the MCP session expecting an error result. */
async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

/** The committed workspace document: the independent view of the store. */
function committed(harness: McpHarness): string {
  return readFileSync(join(harness.directory, "workspace.json"), "utf8");
}

/** Keep every opened fixture so a failing assertion still releases all of them. */
const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

async function harness(): Promise<McpHarness> {
  const started = await startHarness({ now: NOON });
  opened.push(started);
  return started;
}

/** North / Build / Launch: client-1, engagement-1, project-1. */
async function northHierarchy(started: McpHarness): Promise<void> {
  const store = started.store;
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
}

/** South / Build / Launch: client-2, engagement-2, project-2. */
async function southHierarchy(started: McpHarness): Promise<void> {
  const store = started.store;
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-2", name: "Build" });
  await store.createProject({ engagementId: "engagement-2", name: "Launch" });
}

describe("operations: discovery of the query tools", () => {
  it("advertises the three read-only operations with closed schemas and described behavior", async () => {
    const started = await harness();
    const listed = await started.client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));

    const search = byName.get("search_records");
    assert.ok(search !== undefined, "the tool list includes search_records");
    const searchSchema = search.inputSchema as unknown as {
      readonly type: string;
      readonly properties: Record<string, { readonly type: string; readonly description: string }>;
      readonly required: readonly string[];
      readonly additionalProperties: boolean;
    };
    assert.equal(searchSchema.type, "object");
    assert.deepEqual(Object.keys(searchSchema.properties), ["query"]);
    assert.equal(searchSchema.properties["query"].type, "string");
    assert.deepEqual(searchSchema.required, ["query"]);
    assert.equal(searchSchema.additionalProperties, false);
    assert.match(search.description ?? "", /literal/i, "discovery explains literal matching");
    assert.match(search.description ?? "", /blank/i, "discovery explains the blank query");

    const filters = ["owner", "clientId", "engagementId", "projectId"];
    const open = byName.get("list_open_tasks");
    assert.ok(open !== undefined, "the tool list includes list_open_tasks");
    const openSchema = open.inputSchema as unknown as {
      readonly properties: Record<string, { readonly type: string; readonly description: string }>;
      readonly required: readonly string[];
      readonly additionalProperties: boolean;
    };
    assert.deepEqual(Object.keys(openSchema.properties).sort(), [...filters, "sort"].sort());
    for (const key of [...filters, "sort"]) assert.equal(openSchema.properties[key].type, "string");
    assert.deepEqual(openSchema.required, []);
    assert.equal(openSchema.additionalProperties, false);
    assert.match(open.description ?? "", /open, in_progress or waiting/, "discovery names the unfinished statuses");
    for (const choice of ["date", "title", "client"]) {
      assert.ok(openSchema.properties["sort"].description.includes(choice), `the sort description names ${choice}`);
    }

    const due = byName.get("list_due_tasks");
    assert.ok(due !== undefined, "the tool list includes list_due_tasks");
    const dueSchema = due.inputSchema as unknown as {
      readonly properties: Record<string, { readonly type: string; readonly description: string }>;
      readonly required: readonly string[];
      readonly additionalProperties: boolean;
    };
    assert.deepEqual(Object.keys(dueSchema.properties).sort(), [...filters].sort());
    assert.deepEqual(dueSchema.required, []);
    assert.equal(dueSchema.additionalProperties, false);
    assert.match(due.description ?? "", /seven calendar days/i, "discovery states the inclusive due window");
    assert.match(due.description ?? "", /overdue/i, "discovery names the overdue group");
    assert.equal("sort" in dueSchema.properties, false, "list_due_tasks offers no sort");
  });
});

describe("operations: search_records", () => {
  it("D1: matches the Draft tasks of two clients and a meeting's notes, and agrees with the direct endpoint", async () => {
    const started = await harness();
    await northHierarchy(started);
    await southHierarchy(started);
    const store = started.store;
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Draft",
      owner: "Sam",
    });
    await store.createTask({
      clientId: "client-2",
      engagementId: "engagement-2",
      projectId: "project-2",
      title: "Draft",
      owner: "Lee",
    });
    await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Draft", owner: "Sam" });
    await store.setArchived("task", "task-3", true);
    await store.createMeeting({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Kickoff",
      date: "2026-12-18",
      notes: "Review the Draft plan",
    });

    const viaMcp = obj(await callJson(started, "search_records", { query: " dRaFt " }));
    const direct = await postOp(started.origin, "search_records", { query: " dRaFt " });
    assert.equal(direct.status, 200);
    assert.equal(direct.reply.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(direct.reply.headers["cache-control"], "no-store");
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "MCP and direct JSON agree");

    assert.deepEqual(Object.keys(viaMcp).sort(), [
      "clients",
      "engagements",
      "items",
      "meetings",
      "projects",
      "tasks",
    ]);

    const tasks = obj(viaMcp["tasks"]);
    assert.equal(tasks["total"], 2, "the archived Draft task is excluded and the total is exact");
    assert.deepEqual(ids(tasks["hits"]), ["task-1", "task-2"]);
    const first = one(tasks["hits"], "task-1");
    const second = one(tasks["hits"], "task-2");
    assert.equal(first["title"], "Draft");
    assert.deepEqual(first["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
    assert.deepEqual(second["scope"], {
      client: { id: "client-2", name: "South" },
      engagement: { id: "engagement-2", name: "Build" },
      project: { id: "project-2", name: "Launch" },
    });

    const meetings = obj(viaMcp["meetings"]);
    assert.equal(meetings["total"], 1, "a meeting whose notes match is a meeting hit");
    const meeting = one(meetings["hits"], "meeting-1");
    assert.equal(meeting["title"], "Kickoff");
    assert.deepEqual(meeting["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });

    for (const group of ["clients", "engagements", "projects", "items"]) {
      assert.deepEqual(obj(viaMcp[group]), { total: 0, hits: [] }, `${group} is empty for Draft`);
    }
    assert.equal("passages" in viaMcp, false, "the response never carries a passages group");
  });

  it("returns six empty groups for a blank query, keeps secondary-field matches and caps a group at 20 hits", async () => {
    const started = await harness();
    await northHierarchy(started);
    const store = started.store;
    const blank = obj(await callJson(started, "search_records", { query: "   " }));
    assert.deepEqual(Object.keys(blank).sort(), ["clients", "engagements", "items", "meetings", "projects", "tasks"]);
    for (const group of Object.keys(blank)) {
      assert.deepEqual(obj(blank[group]), { total: 0, hits: [] }, `${group} is empty for a blank query`);
    }
    const empty = obj(await callJson(started, "search_records", { query: "" }));
    assert.deepEqual(empty, blank, "the empty query matches the whitespace-only one");

    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      title: "Unrelated title",
      owner: "R&D + Ops",
      context: "notes about a Zebrafish migration",
    });
    const secondary = obj(await callJson(started, "search_records", { query: "zebrafish" }));
    assert.equal(obj(secondary["tasks"])["total"], 1, "a secondary-field match counts");
    assert.deepEqual(ids(obj(secondary["tasks"])["hits"]), ["task-1"]);
    const owner = obj(await callJson(started, "search_records", { query: "r&d + ops" }));
    assert.deepEqual(ids(obj(owner["tasks"])["hits"]), ["task-1"], "the owner field is searched literally");

    for (let index = 0; index < 24; index += 1) {
      await store.createTask({
        clientId: "client-1",
        engagementId: "engagement-1",
        title: `Widget report ${index}`,
        owner: "Sam",
      });
    }
    const many = obj(await callJson(started, "search_records", { query: "widget" }));
    const group = obj(many["tasks"]);
    assert.equal(group["total"], 24, "the total counts every eligible match");
    const hits = list(group["hits"]);
    assert.equal(hits.length, 20, "a group keeps at most 20 hits");
    const created = Array.from({ length: 24 }, (_, index) => `task-${String(index + 2)}`);
    assert.deepEqual(
      ids(hits),
      [...created].sort().slice(0, 20),
      "the selector's rank-then-id order decides the kept hits",
    );

    const hierarchy = obj(await callJson(started, "search_records", { query: "launch" }));
    const projects = list(obj(hierarchy["projects"])["hits"]);
    assert.equal(projects.length, 1);
    assert.deepEqual(projects[0]["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
  });

  it("omits transcripts from the selector so record search never scans passages", () => {
    const passage = {
      id: "p1",
      sourceId: "s1",
      range: { start: 0, end: 13 },
      location: { start: 0, end: 13, line: 1, column: 1 },
      text: "Unique transcript hit here",
    };
    const snapshot = {
      clients: [{ id: "client-1", name: "North", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Build", objectives: "", status: "active" as const }],
      projects: [],
      tasks: [],
      items: [],
      meetings: [{ id: "meeting-1", clientId: "client-1", engagementId: "engagement-1", title: "Kickoff", date: "2026-12-18", notes: "" }],
      transcripts: [
        {
          id: "transcript-1",
          canonicalText: passage.text,
          meetingId: "meeting-1",
          sources: [
            {
              id: "s1",
              format: "txt" as const,
              filename: "minutes.txt",
              extractedText: passage.text,
              originalSha256: "0".repeat(64),
              originalLength: 10,
              passages: [passage],
            },
          ],
        },
      ],
    } as unknown as Snapshot;
    const result = searchRecords(snapshot, "unique transcript");
    assert.equal("passages" in result, false, "no passages group is returned");
    for (const group of Object.values(result)) assert.deepEqual(group, { total: 0, hits: [] });
  });
});

describe("operations: list_open_tasks", () => {
  it("D2: combines the exact owner and project filters with the title ordering", async () => {
    const started = await harness();
    await northHierarchy(started);
    const store = started.store;
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Zebra",
      status: "waiting",
      owner: "Sam",
      dueDate: "2026-12-19",
    });
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Alpha",
      status: "open",
      owner: "Sam",
    });
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      title: "Done thing",
      status: "done",
      owner: "Sam",
    });
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Lee work",
      status: "open",
      owner: "Lee",
    });

    const args = { projectId: "project-1", owner: "Sam", sort: "title" };
    const viaMcp = obj(await callJson(started, "list_open_tasks", args));
    const direct = await postOp(started.origin, "list_open_tasks", args);
    assert.equal(direct.status, 200);
    assert.equal(direct.reply.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "MCP and direct JSON agree");
    assert.deepEqual(Object.keys(viaMcp), ["tasks"]);

    const tasks = list(viaMcp["tasks"]);
    assert.deepEqual(ids(tasks), ["task-2", "task-1"], "title order keeps Alpha before Zebra");
    const alpha = one(viaMcp["tasks"], "task-2");
    const zebra = one(viaMcp["tasks"], "task-1");
    assert.equal(alpha["status"], "open");
    assert.equal(zebra["status"], "waiting");
    assert.equal(zebra["dueDate"], "2026-12-19");
    assert.equal("dueDate" in alpha, false, "an undated task carries no dueDate");
    assert.equal(alpha["projectId"], "project-1", "the project link stays explicit");
    assert.deepEqual(alpha["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
    assert.deepEqual(zebra["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
  });

  it("agrees with the shared Tasks selector for every sort, combined and empty filters and unknown values", async () => {
    const started = await harness();
    await northHierarchy(started);
    await southHierarchy(started);
    const store = started.store;
    const specs: readonly {
      clientId: string;
      engagementId: string;
      projectId?: string;
      title: string;
      status?: "open" | "in_progress" | "waiting" | "done";
      owner?: string;
      dueDate?: string;
    }[] = [
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Delta", status: "open", owner: "Sam", dueDate: "2026-12-20" },
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Alpha", status: "in_progress", owner: "Sam", dueDate: "2026-12-20" },
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Charlie", status: "done", owner: "Sam" },
      { clientId: "client-1", engagementId: "engagement-1", title: "Bravo", status: "waiting", owner: "R&D + Ops" },
      { clientId: "client-2", engagementId: "engagement-2", projectId: "project-2", title: "Echo", status: "open", owner: "Lee", dueDate: "2026-12-18" },
      { clientId: "client-2", engagementId: "engagement-2", title: "Foxtrot", status: "open", owner: "" },
    ];
    for (const spec of specs) await store.createTask(spec);
    await store.createProject({ engagementId: "engagement-1", name: "Sibling" });
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-3",
      title: "Hidden with its project",
      status: "open",
      owner: "Sam",
    });
    await store.setArchived("project", "project-3", true);

    const snapshot = store.snapshot();
    const expected = (sort: string | undefined, args: Record<string, unknown>): readonly string[] => {
      const scopes: BoardScope[] = [];
      for (const key of ["clientId", "engagementId", "projectId"] as const) {
        const value = args[key];
        if (typeof value === "string" && value !== "") {
          const kind = key === "clientId" ? "client" : key === "engagementId" ? "engagement" : "project";
          scopes.push({ kind, id: value });
        }
      }
      const owner = typeof args["owner"] === "string" ? (args["owner"] as string) : "";
      return selectWorkspaceRecords(snapshot, "tasks", sort)
        .filter((task) => OPEN_STATUSES.has(task.status))
        .filter((task) => owner === "" || task.owner === owner)
        .filter((task) => scopes.every((scope) => taskInScope(task, scope)))
        .map((task) => task.id);
    };

    const cases: readonly [string, Record<string, unknown>][] = [
      ["omitted sort", {}],
      ["date sort", { sort: "date" }],
      ["title sort", { sort: "title" }],
      ["client sort", { sort: "client" }],
      ["owner", { owner: "Sam" }],
      ["owner with punctuation", { owner: "R&D + Ops" }],
      ["clientId", { clientId: "client-2" }],
      ["engagementId", { engagementId: "engagement-1" }],
      ["projectId", { projectId: "project-2" }],
      ["combined", { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", owner: "Sam" }],
      ["empty filters", { owner: "", clientId: "", engagementId: "", projectId: "" }],
      ["unknown owner", { owner: "nobody" }],
      ["unknown client", { clientId: "client-99" }],
      ["unknown project", { projectId: "project-99" }],
      ["archived project", { projectId: "project-3" }],
    ];
    for (const [label, args] of cases) {
      const result = obj(await callJson(started, "list_open_tasks", args));
      assert.deepEqual(
        ids(result["tasks"]),
        expected(args["sort"] as string | undefined, args),
        `list_open_tasks matches the selector for ${label}`,
      );
    }
    const all = list(obj(await callJson(started, "list_open_tasks", {}))["tasks"]);
    assert.equal(all.some((task) => task["status"] === "done"), false, "done tasks are never listed");
    assert.equal(JSON.stringify(all).includes("project-3"), false, "work under an archived project is excluded");
    assert.equal(all.length, 5, "the uncapped list keeps open, in_progress and waiting work only");
  });
});

describe("operations: list_due_tasks", () => {
  it("D3: returns the local today and both inclusive groups for the exact client and owner", async () => {
    const started = await harness();
    await northHierarchy(started);
    await southHierarchy(started);
    const store = started.store;
    const sam = { owner: "Sam", status: "open" as const };
    await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Yesterday", dueDate: "2026-12-17", ...sam });
    await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Today", dueDate: "2026-12-18", ...sam });
    await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Last day", dueDate: "2026-12-25", ...sam });
    await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Too late", dueDate: "2026-12-26", ...sam });
    await store.createTask({ clientId: "client-2", engagementId: "engagement-2", title: "South today", dueDate: "2026-12-18", ...sam });

    const args = { clientId: "client-1", owner: "Sam" };
    const viaMcp = obj(await callJson(started, "list_due_tasks", args));
    const direct = await postOp(started.origin, "list_due_tasks", args);
    assert.equal(direct.status, 200);
    assert.equal(direct.reply.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "MCP and direct JSON agree");

    assert.deepEqual(Object.keys(viaMcp).sort(), ["dueSoon", "overdue", "today"]);
    assert.equal(viaMcp["today"], "2026-12-18", "today is the injected local calendar day");
    assert.deepEqual(ids(viaMcp["overdue"]), ["task-1"]);
    assert.deepEqual(ids(viaMcp["dueSoon"]), ["task-2", "task-3"]);
    const soon = list(viaMcp["dueSoon"]);
    assert.equal(soon[0]["dueDate"], "2026-12-18");
    assert.equal(soon[1]["dueDate"], "2026-12-25", "today plus seven days is inclusive");
    assert.deepEqual(soon[0]["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    });
    assert.equal(JSON.stringify(viaMcp).includes("task-4"), false, "the day after the window is left out");
    assert.equal(JSON.stringify(viaMcp).includes("task-5"), false, "another client's task is left out");

    const unfiltered = obj(await callJson(started, "list_due_tasks", {}));
    assert.deepEqual(ids(unfiltered["overdue"]), ["task-1"]);
    assert.deepEqual(ids(unfiltered["dueSoon"]), ["task-2", "task-5", "task-3"], "same-day ties keep ascending id order");
  });

  it("agrees with selectDueTasks after narrowing by engagement and project, including ties and window edges", async () => {
    const started = await harness();
    await northHierarchy(started);
    await southHierarchy(started);
    const store = started.store;
    const specs: readonly {
      clientId: string;
      engagementId: string;
      projectId?: string;
      title: string;
      status?: "open" | "in_progress" | "waiting" | "done";
      owner?: string;
      dueDate?: string;
    }[] = [
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Overdue", dueDate: "2026-12-17", owner: "Sam" },
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Tie A", dueDate: "2026-12-18", owner: "Sam", status: "in_progress" },
      { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", title: "Tie B", dueDate: "2026-12-18", owner: "Sam", status: "waiting" },
      { clientId: "client-1", engagementId: "engagement-1", title: "Edge", dueDate: "2026-12-25", owner: "Sam" },
      { clientId: "client-1", engagementId: "engagement-1", title: "After", dueDate: "2026-12-26", owner: "Sam" },
      { clientId: "client-1", engagementId: "engagement-1", title: "Done", dueDate: "2026-12-18", owner: "Sam", status: "done" },
      { clientId: "client-1", engagementId: "engagement-1", title: "Undated", owner: "Sam" },
      { clientId: "client-2", engagementId: "engagement-2", projectId: "project-2", title: "South", dueDate: "2026-12-18", owner: "Lee" },
    ];
    for (const spec of specs) await store.createTask(spec);
    await store.createProject({ engagementId: "engagement-1", name: "Sibling" });
    await store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-3",
      title: "Hidden",
      dueDate: "2026-12-18",
      owner: "Sam",
    });
    await store.setArchived("project", "project-3", true);

    const snapshot = store.snapshot();
    const selected = selectDueTasks(snapshot, "2026-12-18", {});
    const keepFor = (args: Record<string, unknown>) => {
      const scopes: BoardScope[] = [];
      for (const key of ["clientId", "engagementId", "projectId"] as const) {
        const value = args[key];
        if (typeof value === "string" && value !== "") {
          const kind = key === "clientId" ? "client" : key === "engagementId" ? "engagement" : "project";
          scopes.push({ kind, id: value });
        }
      }
      const owner = typeof args["owner"] === "string" ? (args["owner"] as string) : "";
      return (task: (typeof selected.overdue)[number]) =>
        (owner === "" || task.owner === owner) && scopes.every((scope) => taskInScope(task, scope));
    };
    const cases: readonly Record<string, unknown>[] = [
      {},
      { engagementId: "engagement-2" },
      { engagementId: "engagement-1" },
      { clientId: "client-2" },
      { projectId: "project-1" },
      { projectId: "project-2", clientId: "client-1" },
      { owner: "Lee" },
      { owner: "nobody" },
      { owner: "", clientId: "", engagementId: "", projectId: "" },
    ];
    for (const args of cases) {
      const result = obj(await callJson(started, "list_due_tasks", args));
      assert.equal(result["today"], "2026-12-18");
      const keep = keepFor(args);
      assert.deepEqual(
        ids(result["overdue"]),
        selected.overdue.filter(keep).map((task) => task.id),
        `overdue agrees with selectDueTasks for ${JSON.stringify(args)}`,
      );
      assert.deepEqual(
        ids(result["dueSoon"]),
        selected.dueSoon.filter(keep).map((task) => task.id),
        `dueSoon agrees with selectDueTasks for ${JSON.stringify(args)}`,
      );
    }
    const all = obj(await callJson(started, "list_due_tasks", {}));
    assert.deepEqual(ids(all["overdue"]), ["task-1"]);
    assert.deepEqual(ids(all["dueSoon"]), ["task-2", "task-3", "task-8", "task-4"]);
    assert.equal(JSON.stringify(all).includes("Done"), false, "done tasks never qualify");
    assert.equal(JSON.stringify(all).includes("Hidden"), false, "an archived project's task stays hidden");
    assert.equal(JSON.stringify(all).includes("Undated"), false, "undated tasks never qualify");
  });
});

describe("operations: argument validation and read-only behavior", () => {
  it("refuses invalid query arguments with readable 400 reasons while accepting blank filters", async () => {
    const started = await harness();
    await northHierarchy(started);
    const invalid: readonly [string, Record<string, unknown>, string][] = [
      ["search_records", {}, "Missing argument: query."],
      ["search_records", { query: 7 }, "Argument query must be a string."],
      ["search_records", { query: "x", extra: 1 }, "Unknown argument: extra."],
      ["list_open_tasks", { sort: "due" }, "Argument sort must be one of date, title, client."],
      ["list_open_tasks", { sort: "" }, "Argument sort must be one of date, title, client."],
      ["list_open_tasks", { owner: 1 }, "Argument owner must be a string."],
      ["list_open_tasks", { clientId: true }, "Argument clientId must be a string."],
      ["list_due_tasks", { sort: "title" }, "Unknown argument: sort."],
      ["list_due_tasks", { clientId: 4 }, "Argument clientId must be a string."],
      ["list_due_tasks", { extra: "y" }, "Unknown argument: extra."],
    ];
    for (const [operation, args, reason] of invalid) {
      const direct = await postOp(started.origin, operation, args);
      assert.equal(direct.status, 400, `${operation} with ${JSON.stringify(args)} is refused`);
      assert.deepEqual(direct.envelope, { error: reason });
      assert.equal(await callError(started, operation, args), reason, `${operation} forwards the same reason over MCP`);
    }
    const blankFilters = { owner: "", clientId: "", engagementId: "", projectId: "" };
    assert.deepEqual(await callJson(started, "list_open_tasks", blankFilters), { tasks: [] });
    assert.deepEqual(await callJson(started, "list_due_tasks", blankFilters), {
      today: "2026-12-18",
      overdue: [],
      dueSoon: [],
    });
  });

  it("leaves the committed workspace and activity journal unchanged across reads and refusals", async () => {
    const started = await harness();
    await northHierarchy(started);
    await started.store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      title: "Observed",
      owner: "Sam",
      dueDate: "2026-12-18",
    });
    const before = committed(started);
    const activityBefore = JSON.stringify(started.store.snapshot().activity ?? []);
    const snapshotBefore = JSON.stringify(started.store.snapshot());

    await callJson(started, "search_records", { query: "observed" });
    await callJson(started, "list_open_tasks", { owner: "Sam" });
    await callJson(started, "list_due_tasks", { clientId: "client-1" });
    assert.equal((await postOp(started.origin, "search_records", { query: "observed" })).status, 200);
    assert.equal((await postOp(started.origin, "list_open_tasks", { sort: "bogus" })).status, 400);
    assert.equal((await postOp(started.origin, "list_due_tasks", {})).status, 200);

    assert.equal(committed(started), before, "the committed workspace stays byte-identical");
    assert.equal(JSON.stringify(started.store.snapshot().activity ?? []), activityBefore, "the journal is untouched");
    assert.equal(JSON.stringify(started.store.snapshot()), snapshotBefore, "the snapshot is untouched");
  });
});
