/**
 * The three create operations of the loopback JSON endpoint over the real
 * running web application: `create_task`, `create_work_item` and `create_meeting`.
 *
 * Every scenario starts its own fixture (`test/mcp-harness.ts`): a temporary
 * on-disk store, the real loopback route table and the SDK client connected to
 * the child stdio bridge. Records are seeded through the harness store so the
 * generated ids follow that workspace's own creation order, and each fixture is
 * closed when its scenario ends.
 *
 * The MCP result is compared with the running store's committed snapshot — the
 * stored fields, their presence or absence, the resolved parent links, the
 * defaults and the activity event the same commit appended — and with the
 * committed `workspace.json`. The JSON interface is exercised directly through
 * `POST /api/ops` for every refusal, comparing the snapshot and the committed
 * document before and after so a refused create leaves records, counters and
 * activity unchanged. A created task is then read from its served detail page
 * through `test/record-page.ts`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { MissingRecordError } from "../src/model.ts";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import type { Store } from "../src/store.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { readForm } from "./form-page.ts";
import { readRecord } from "./record-page.ts";

/**
 * Wait for one create operation's reply. The create branches answer with the
 * awaitable reply adapter, so `then` carries the committed `{ result }` or the
 * mapped refusal once the write's queue has settled; the synchronous read
 * branches resolve immediately.
 */
function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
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

/** POST one URL-encoded form to a served path with a matching Origin. */
function postForm(origin: string, path: string, form: Record<string, string>): Promise<RawReply> {
  const url = new URL(origin);
  const body = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        method: "POST",
        path,
        headers: { host: url.host, origin, "content-type": "application/x-www-form-urlencoded" },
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

/** One GET from the running origin, returning the served HTML. */
function getHtml(origin: string, path: string): Promise<string> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: url.hostname, port: Number(url.port), method: "GET", path, headers: { host: url.host }, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve(body));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Call one operation through the MCP session and parse its JSON text block. */
async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

/** Call one operation through the MCP session expecting an error result. */
async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

/** The committed workspace document: an independent view of what was saved. */
function committed(harness: McpHarness): string {
  return readFileSync(join(harness.directory, "workspace.json"), "utf8");
}

/** Keep every opened fixture so a failing assertion still releases it. */
const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

/** Start one fixture and close it when the scenario ends. */
async function withHarness(run: (started: McpHarness) => Promise<void>): Promise<void> {
  const started = await startHarness();
  opened.push(started);
  try {
    await run(started);
  } finally {
    await started.close();
  }
}

/** North / Build: client-1 with its one visible engagement engagement-1. */
async function northBuild(started: McpHarness): Promise<void> {
  const store = started.store;
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
}

/** The last activity event of the snapshot: the create the commit appended. */
function lastEvent(store: Store): Json {
  const activity = store.snapshot().activity ?? [];
  const last = activity[activity.length - 1];
  assert.ok(last !== undefined, "the snapshot carries the created event");
  return obj(last);
}

describe("operations: create discovery", () => {
  it("advertises the three create tools with closed schemas, vocabulary and placement descriptions", async () => {
    await withHarness(async (started) => {
      const listed = await started.client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, { readonly type: string; readonly description: string }>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schemaOf = (name: string): { readonly tool: (typeof listed.tools)[number]; readonly schema: Schema } => {
        const tool = byName.get(name);
        assert.ok(tool !== undefined, `the tool list includes ${name}`);
        const schema = tool.inputSchema as unknown as Schema;
        assert.equal(schema.type, "object");
        assert.equal(schema.additionalProperties, false);
        return { tool, schema };
      };
      const placement = ["clientId", "engagementId", "projectId"];

      const task = schemaOf("create_task");
      assert.deepEqual(Object.keys(task.schema.properties), [...placement, "title", "status", "priority", "owner", "dueDate", "context"]);
      assert.deepEqual([...task.schema.required], ["title"]);
      for (const key of Object.keys(task.schema.properties)) {
        assert.equal(task.schema.properties[key].type, "string", `create_task ${key} is a string`);
        assert.ok(task.schema.properties[key].description.length > 0, `create_task ${key} is described`);
      }
      const taskText = JSON.stringify(task.tool);
      for (const word of ["open", "in_progress", "waiting", "done", "low", "normal", "high"]) {
        assert.ok(taskText.includes(word), `create_task discovery names ${word}`);
      }
      assert.match(task.tool.description ?? "", /default/i, "create_task explains its defaults");
      assert.match(task.tool.description ?? "", /YYYY-MM-DD/, "create_task explains the calendar date");

      const item = schemaOf("create_work_item");
      assert.deepEqual(Object.keys(item.schema.properties), [...placement, "title", "kind", "context", "state"]);
      assert.deepEqual([...item.schema.required], ["title", "kind"]);
      const itemText = JSON.stringify(item.tool);
      for (const word of ["decision", "question", "blocker", "commitment", "waiting", "follow_up", "open", "closed"]) {
        assert.ok(itemText.includes(word), `create_work_item discovery names ${word}`);
      }

      const meeting = schemaOf("create_meeting");
      assert.deepEqual(Object.keys(meeting.schema.properties), [...placement, "title", "date", "notes"]);
      assert.deepEqual([...meeting.schema.required], ["title", "date"]);
      assert.match(meeting.tool.description ?? "", /YYYY-MM-DD/, "create_meeting explains the calendar date");

      // The placement choice, ambiguity, projectless behaviour and parent match
      // are described in the properties, because discovery forwards no choices.
      for (const entry of [task, item, meeting]) {
        const text = JSON.stringify(entry.tool);
        assert.match(text, /sole effectively visible engagement|exactly one visible engagement/, "placement naming describes a sole-visible-engagement client");
        assert.match(text, /empty string/i, "placement naming explains projectless placement");
        for (const key of Object.keys(entry.schema.properties)) {
          assert.equal("choices" in entry.schema.properties[key], false, `forwarded ${key} carries no choices, so the description names them`);
        }
      }
    });
  });
});

describe("operations: create D1 — task under the sole visible engagement", () => {
  it("commits the task, returns its projection and serves it on the task detail page", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      const outcome = await callJson(started, "create_task", {
        clientId: "client-1",
        title: "Send draft",
        owner: "Sam",
        dueDate: "2026-12-21",
      });
      const task = obj(outcome["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["title"], "Send draft");
      assert.equal(task["status"], "open");
      assert.equal(task["priority"], "normal");
      assert.equal(task["owner"], "Sam");
      assert.equal(task["dueDate"], "2026-12-21");
      assert.equal(task["context"], "");
      assert.equal(task["clientId"], "client-1");
      assert.equal(task["engagementId"], "engagement-1");
      assert.equal("projectId" in task, false, "a projectless task carries no projectId field");
      assert.deepEqual(task["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });

      const snapshot = started.store.snapshot();
      const stored = snapshot.tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined, "the running store holds task-1");
      assert.deepEqual(obj(stored), task === undefined ? {} : {
        id: "task-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        title: "Send draft",
        status: "open",
        priority: "normal",
        owner: "Sam",
        dueDate: "2026-12-21",
        context: "",
      });
      const event = lastEvent(started.store);
      assert.equal(event["action"], "create");
      assert.equal(event["targetKind"], "task");
      assert.equal(event["targetId"], "task-1");

      const document = JSON.parse(committed(started)) as { tasks: Json[]; nextIds: Record<string, number>; activity: Json[] };
      assert.deepEqual(document.tasks.map((entry) => entry["id"]), ["task-1"]);
      assert.equal(document.nextIds["tasks"], 2, "the store allocated the next task counter");
      assert.equal(document.activity.length, snapshot.activity?.length, "the committed document holds the journal the snapshot exposes");

      const html = await getHtml(started.origin, "/tasks/task-1");
      const record = readRecord(html);
      assert.equal(record.title(), "Send draft");
      assert.equal(record.fact("Owner").text, "Sam");
      assert.deepEqual(record.ancestry().map((entry) => entry.href), ["/clients/client-1", "/engagements/engagement-1"]);
    });
  });
});

describe("operations: create D2 — work item under a project and projectless meeting", () => {
  it("commits both records with their create events and named scope", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });

      const itemOutcome = await callJson(started, "create_work_item", {
        projectId: "project-1",
        title: "Choose date",
        kind: "question",
      });
      const item = obj(itemOutcome["item"]);
      assert.equal(item["id"], "item-1");
      assert.equal(item["kind"], "question");
      assert.equal(item["state"], "open");
      assert.equal(item["context"], "");
      assert.equal(item["projectId"], "project-1");
      assert.deepEqual(item["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });

      const meetingOutcome = await callJson(started, "create_meeting", {
        engagementId: "engagement-1",
        title: "Review",
        date: "2026-12-18",
        notes: "Send draft",
      });
      const meeting = obj(meetingOutcome["meeting"]);
      assert.equal(meeting["id"], "meeting-1");
      assert.equal(meeting["title"], "Review");
      assert.equal(meeting["date"], "2026-12-18");
      assert.equal(meeting["notes"], "Send draft");
      assert.equal("projectId" in meeting, false, "a projectless meeting carries no projectId field");
      assert.deepEqual(meeting["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });

      const snapshot = started.store.snapshot();
      assert.deepEqual(
        snapshot.items.map((entry) => entry.id),
        ["item-1"],
      );
      assert.deepEqual(
        snapshot.meetings.map((entry) => entry.id),
        ["meeting-1"],
      );
      const events = (snapshot.activity ?? []).slice(-2).map((entry) => ({ action: entry.action, targetKind: entry.targetKind, targetId: entry.targetId }));
      assert.deepEqual(events, [
        { action: "create", targetKind: "item", targetId: "item-1" },
        { action: "create", targetKind: "meeting", targetId: "meeting-1" },
      ]);
      const document = JSON.parse(committed(started)) as { items: Json[]; meetings: Json[]; activity: Json[] };
      assert.deepEqual(document.items.map((entry) => entry["id"]), ["item-1"]);
      assert.deepEqual(document.meetings.map((entry) => entry["id"]), ["meeting-1"]);
      assert.deepEqual(
        document.activity.slice(-2).map((entry) => [entry["action"], entry["targetKind"], entry["targetId"]]),
        [
          ["create", "item", "item-1"],
          ["create", "meeting", "meeting-1"],
        ],
      );
    });
  });
});

describe("operations: create D3 — client ambiguity and retry in the same session", () => {
  it("refuses the ambiguous client, leaves everything unchanged and saves the retry under Support", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createEngagement({ clientId: "client-1", name: "Support" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const text = await callError(started, "create_task", { clientId: "client-1", title: "Prepare" });
      assert.equal(text, "Choose an engagement for North (client-1) from Build (engagement-1), Support (engagement-2).");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the refusal leaves the committed document unchanged");

      const outcome = await callJson(started, "create_task", {
        clientId: "client-1",
        engagementId: "engagement-2",
        title: "Prepare",
      });
      const task = obj(outcome["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["engagementId"], "engagement-2");
      assert.deepEqual(task["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-2", name: "Support" },
        project: null,
      });
      const snapshot = started.store.snapshot();
      assert.equal(snapshot.tasks.length, 1);
      assert.equal(snapshot.tasks[0].engagementId, "engagement-2");
      assert.equal(lastEvent(started.store)["targetId"], "task-1");
      assert.equal(snapshot.activity?.length, (JSON.parse(before) as { activity: Json[] }).activity.length + 1);
      const document = JSON.parse(committed(started)) as { tasks: Json[] };
      assert.deepEqual(document.tasks.map((entry) => entry["title"]), ["Prepare"]);
      assert.equal(document.tasks[0]["engagementId"], "engagement-2");
    });
  });
});

describe("operations: create — supplied optional values and preserved text", () => {
  it("keeps supplied enum values and text, leaves a blank due date undated and escapes on the page", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      const created = obj(
        (
          await callJson(started, "create_task", {
            clientId: "client-1",
            title: "  Send <draft> & notes  ",
            status: "waiting",
            priority: "high",
            owner: "  R&D <Ops>  ",
            dueDate: "",
            context: "Line one <b>bold</b>",
          })
        )["task"],
      );
      assert.equal(created["title"], "  Send <draft> & notes  ", "the title is stored exactly as supplied");
      assert.equal(created["status"], "waiting");
      assert.equal(created["priority"], "high");
      assert.equal(created["owner"], "  R&D <Ops>  ", "the owner keeps its surrounding spaces");
      assert.equal(created["context"], "Line one <b>bold</b>", "the context is stored untrimmed");
      assert.equal("dueDate" in created, false, "a blank due date leaves the task undated");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined);
      assert.equal(stored.dueDate, undefined);
      assert.equal("projectId" in stored, false, "an empty projectId resolves to the projectless engagement chain");

      const html = await getHtml(started.origin, "/tasks/task-1");
      const record = readRecord(html);
      assert.equal(record.title().trim(), "Send <draft> & notes", "the page shows the stored title");
      assert.equal(record.fact("Owner").text.trim(), "R&D <Ops>");
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.title, "  Send <draft> & notes  ");
      assert.equal(html.includes("<draft>"), false, "the title is escaped on the raw page");
      assert.equal(html.includes("<b>bold</b>"), false, "the context is escaped on the raw page");
      assert.match(html, /&lt;draft&gt;/);
      assert.ok(record.hasFact("Due date"), "a blank due date still shows its Due date fact");
      assert.equal(record.fact("Due date").text, "(none)", "an undated task shows the page's blank placeholder");
    });
  });

  it("keeps an engagement-only task projectless and a supplied blank projectId projectless", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      const withEngagement = obj(
        (await callJson(started, "create_task", { engagementId: "engagement-1", title: "Plan" }))["task"],
      );
      assert.equal(withEngagement["projectId"], undefined);
      assert.equal(obj(withEngagement["scope"])["project"], null);
      const withBlankProject = obj(
        (await callJson(started, "create_task", { engagementId: "engagement-1", projectId: "", title: "Plan again" }))["task"],
      );
      assert.equal("projectId" in withBlankProject, false);
      assert.equal(obj(withBlankProject["scope"])["project"], null);
      const onProject = obj(
        (await callJson(started, "create_meeting", { projectId: "project-1", title: "Kickoff", date: "2026-12-20" }))["meeting"],
      );
      assert.equal(onProject["projectId"], "project-1");
      assert.deepEqual(onProject["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
    });
  });
});

describe("operations: create — refusals through POST /api/ops leave the workspace unchanged", () => {
  it("refuses impossible dates, invalid kind, mismatched parents, blank title, unsupported fields and non-strings", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      await started.store.createClient({ name: "South" });
      await started.store.createEngagement({ clientId: "client-2", name: "Elsewhere" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const activityBefore = started.store.snapshot().activity?.length ?? 0;

      const refused = await postJson(started.origin, {
        operation: "create_meeting",
        arguments: { engagementId: "engagement-1", title: "Review", date: "2023-02-29" },
      });
      assert.equal(refused.status, 400);
      assert.deepEqual(JSON.parse(refused.body), { error: "meeting.date must be a real calendar date" });

      const badFormat = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "Task", dueDate: "21/12/2026" },
      });
      assert.equal(badFormat.status, 400);
      assert.deepEqual(JSON.parse(badFormat.body), { error: "Enter a valid date for due date" });

      const badKind = await postJson(started.origin, {
        operation: "create_work_item",
        arguments: { engagementId: "engagement-1", title: "Item", kind: "idea" },
      });
      assert.equal(badKind.status, 400);
      assert.deepEqual(JSON.parse(badKind.body), {
        error: "Argument kind must be one of decision, question, blocker, commitment, waiting, follow_up.",
      });

      const mismatched = await postJson(started.origin, {
        operation: "create_task",
        arguments: { clientId: "client-2", engagementId: "engagement-1", title: "Task" },
      });
      assert.equal(mismatched.status, 400);
      assert.deepEqual(JSON.parse(mismatched.body), { error: "The supplied parent IDs do not match." });

      const mismatchedProject = await postJson(started.origin, {
        operation: "create_meeting",
        arguments: { engagementId: "engagement-2", projectId: "project-1", title: "Review", date: "2026-12-18" },
      });
      assert.equal(mismatchedProject.status, 400);
      assert.deepEqual(JSON.parse(mismatchedProject.body), { error: "The supplied parent IDs do not match." });

      const blankTitle = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "   " },
      });
      assert.equal(blankTitle.status, 400);
      assert.deepEqual(JSON.parse(blankTitle.body), { error: "Title is required" });

      const activeStatus = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "Plan", status: "active" },
      });
      assert.equal(activeStatus.status, 400);
      assert.deepEqual(JSON.parse(activeStatus.body), { error: "Choose a valid status" });

      const impossibleDate = await postJson(started.origin, {
        operation: "create_task",
        arguments: { engagementId: "engagement-1", title: "Plan", dueDate: "2026-02-30" },
      });
      assert.equal(impossibleDate.status, 400);
      assert.deepEqual(JSON.parse(impossibleDate.body), { error: "Enter a valid date for due date" });

      // The served engagement task form refuses the same three corrections with
      // those same words beside the field each one names.
      const formPath = "/engagements/engagement-1/tasks/new";
      const servedForm = readForm(await getHtml(started.origin, formPath)).values;
      const refusedTitle = await postForm(started.origin, formPath, { ...servedForm, title: "   " });
      assert.equal(refusedTitle.status, 400);
      assert.equal(readForm(refusedTitle.body).message("title"), "Title is required");
      const refusedStatus = await postForm(started.origin, formPath, {
        ...servedForm,
        title: "Plan",
        status: "active",
      });
      assert.equal(refusedStatus.status, 400);
      assert.equal(readForm(refusedStatus.body).message("status"), "Choose a valid status");
      const refusedDate = await postForm(started.origin, formPath, {
        ...servedForm,
        title: "Plan",
        dueDate: "2026-02-30",
      });
      assert.equal(refusedDate.status, 400);
      assert.equal(readForm(refusedDate.body).message("dueDate"), "Enter a valid date for due date");
      assert.equal(started.store.snapshot().tasks.length, 0, "no form refusal saves a task");

      const noPlacement = await postJson(started.origin, {
        operation: "create_meeting",
        arguments: { title: "Review", date: "2026-12-18" },
      });
      assert.equal(noPlacement.status, 400);
      assert.deepEqual(JSON.parse(noPlacement.body), { error: "Choose a client, engagement or project." });

      for (const field of ["id", "archived", "clearProject"]) {
        const reply = await postJson(started.origin, {
          operation: "create_task",
          arguments: { engagementId: "engagement-1", title: "Task", [field]: field === "archived" ? true : "task-9" },
        });
        assert.equal(reply.status, 400, `${field} is refused`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }

      for (const [key, value] of [
        ["title", 42],
        ["dueDate", false],
        ["owner", null],
      ] as const) {
        const reply = await postJson(started.origin, {
          operation: "create_task",
          arguments: { engagementId: "engagement-1", title: "Task", [key]: value },
        });
        assert.equal(reply.status, 400, `${key} must be a string`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Argument ${key} must be a string.` });
      }

      const blankClient = await postJson(started.origin, {
        operation: "create_task",
        arguments: { clientId: "   ", title: "Task" },
      });
      assert.equal(blankClient.status, 400);
      assert.deepEqual(JSON.parse(blankClient.body), { error: "Argument clientId must not be blank." });

      assert.equal(JSON.stringify(started.store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "every refusal leaves the committed document unchanged");
      assert.equal(started.store.snapshot().activity?.length, activityBefore, "no refusal appends an activity event");
    });
  });

  it("answers 404 with the placement resolver's unknown target message and keeps the generic fallback elsewhere", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      const unknown = await postJson(started.origin, {
        operation: "create_meeting",
        arguments: { projectId: "project-77", title: "Review", date: "2026-12-18" },
      });
      assert.equal(unknown.status, 404);
      assert.deepEqual(JSON.parse(unknown.body), { error: "Unknown project project-77." });

      const unknownClient = await postJson(started.origin, {
        operation: "create_task",
        arguments: { clientId: "client-77", title: "Task" },
      });
      assert.equal(unknownClient.status, 404);
      assert.deepEqual(JSON.parse(unknownClient.body), { error: "Unknown client client-77." });

      // Any other missing-record failure keeps the generic not-found reason.
      const failing = new Proxy(started.store, {
        get(target, prop, receiver) {
          if (prop === "createTask") {
            return () => Promise.reject(new MissingRecordError("task-9 is missing at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const pending = runOperation(
        failing,
        () => new Date(),
        Buffer.from(JSON.stringify({ operation: "create_task", arguments: { clientId: "client-1", title: "Task" } })),
      );
      assert.throws(() => Reflect.get(pending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(pending, "body"), "the body is guarded until the write settles");
      const settled = await settle(pending);
      assert.equal(settled.status, 404);
      assert.deepEqual(JSON.parse(settled.body), { error: "Not found." });
      assert.equal(settled.body.includes("/tmp/secret"), false);

      const unexpected = new Proxy(started.store, {
        get(target, prop, receiver) {
          if (prop === "createItem") {
            return () => Promise.reject(new Error("boom at /tmp/workspace.json"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const failed = await settle(
        runOperation(
          unexpected,
          () => new Date(),
          Buffer.from(
            JSON.stringify({
              operation: "create_work_item",
              arguments: { engagementId: "engagement-1", title: "Item", kind: "question" },
            }),
          ),
        ),
      );
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: "An unexpected error occurred." });
      assert.equal(failed.body.includes("workspace.json"), false);
    });
  });
});

describe("operations: create D2 — the task form's correction flow keeps the submitted values", () => {
  it("shows Title is required, then Enter a valid date for due date, then saves the corrected task", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      const formPath = "/engagements/engagement-1/tasks/new";
      const served = readForm(await getHtml(started.origin, formPath)).values;
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);

      const blankTitle = await postForm(started.origin, formPath, {
        ...served,
        title: "   ",
        projectId: "project-1",
        dueDate: "2026-02-30",
      });
      assert.equal(blankTitle.status, 400, "a blank title is refused");
      const titleRefusal = readForm(blankTitle.body);
      assert.equal(titleRefusal.message("title"), "Title is required");
      assert.equal(started.store.snapshot().tasks.length, 0, "the title refusal saves nothing");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the title refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the title refusal leaves the committed document unchanged");

      const correctedTitle = await postForm(started.origin, formPath, {
        ...titleRefusal.values,
        title: "Plan",
      });
      assert.equal(correctedTitle.status, 400, "the impossible due date is refused");
      const dateRefusal = readForm(correctedTitle.body);
      assert.equal(dateRefusal.message("dueDate"), "Enter a valid date for due date");
      assert.equal(dateRefusal.value("title"), "Plan", "the submitted title is retained");
      assert.equal(dateRefusal.value("projectId"), "project-1", "the selected project is retained");
      assert.equal(started.store.snapshot().tasks.length, 0, "the date refusal saves nothing");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the date refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the date refusal leaves the committed document unchanged");

      const saved = await postForm(started.origin, formPath, {
        ...dateRefusal.values,
        dueDate: "2026-02-28",
      });
      assert.equal(saved.status, 303, "the corrected save redirects");
      assert.equal(saved.headers.location, "/tasks/task-1", "the save redirects to the saved task");
      const stored = started.store.snapshot().tasks.find((entry) => entry.id === "task-1");
      assert.ok(stored !== undefined, "the corrected save stores task-1");
      assert.equal(stored.title, "Plan");
      assert.equal(stored.projectId, "project-1");
      assert.equal(stored.dueDate, "2026-02-28");
      const record = readRecord(await getHtml(started.origin, "/tasks/task-1"));
      assert.equal(record.title(), "Plan");
      assert.equal(record.fact("Project").text, "Launch");
      assert.equal(record.fact("Due date").datetime, "2026-02-28");
      assert.equal(JSON.parse(committed(started)).tasks.length, 1, "the committed document holds the one task");
    });
  });
});

describe("operations: create D3 — an invalid status through MCP leaves the workspace unchanged and the retry succeeds", () => {
  it("answers Choose a valid status as one error text block and then saves waiting as task-1", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const eventsBefore = started.store.snapshot().activity?.length ?? 0;

      const text = await callError(started, "create_task", {
        engagementId: "engagement-1",
        title: "Plan",
        status: "active",
      });
      assert.equal(text, "Choose a valid status");
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the refusal leaves the committed document unchanged");
      assert.equal(started.store.snapshot().tasks.length, 0);

      const task = obj(
        (
          await callJson(started, "create_task", {
            engagementId: "engagement-1",
            title: "Plan",
            status: "waiting",
          })
        )["task"],
      );
      assert.equal(task["id"], "task-1");
      assert.equal(task["status"], "waiting");
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.status, "waiting");
      const document = JSON.parse(committed(started)) as { tasks: Json[]; nextIds: Record<string, number>; activity: Json[] };
      assert.deepEqual(document.tasks.map((entry) => entry["id"]), ["task-1"]);
      assert.equal(document.nextIds["tasks"], 2, "the one accepted create consumed one task id");
      assert.equal(started.store.snapshot().activity?.length, eventsBefore + 1, "exactly one create event is appended");
      const event = lastEvent(started.store);
      assert.equal(event["action"], "create");
      assert.equal(event["targetKind"], "task");
      assert.equal(event["targetId"], "task-1");
    });
  });
});

describe("operations: create D4 — a corrected project selection after a malformed due date", () => {
  it("refuses the malformed date on project-1, then links the task to project-2 and keeps project-1 empty", async () => {
    await withHarness(async (started) => {
      await northBuild(started);
      await started.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      await started.store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      const before = JSON.stringify(started.store.snapshot());
      const documentBefore = committed(started);
      const eventsBefore = started.store.snapshot().activity?.length ?? 0;

      const refused = await postJson(started.origin, {
        operation: "create_task",
        arguments: { projectId: "project-1", title: "Plan", dueDate: "21/12/2026" },
      });
      assert.equal(refused.status, 400);
      assert.deepEqual(JSON.parse(refused.body), { error: "Enter a valid date for due date" });
      assert.equal(JSON.stringify(started.store.snapshot()), before, "the refusal leaves the snapshot unchanged");
      assert.equal(committed(started), documentBefore, "the refusal leaves the committed document unchanged");

      const accepted = await postJson(started.origin, {
        operation: "create_task",
        arguments: { projectId: "project-2", title: "Plan", dueDate: "2026-12-21" },
      });
      assert.equal(accepted.status, 200);
      const acceptedBody = obj(JSON.parse(accepted.body));
      const task = obj(obj(obj(acceptedBody["result"])["task"]));
      assert.equal(task["id"], "task-1");
      assert.equal(task["projectId"], "project-2");
      assert.equal(started.store.snapshot().tasks.find((entry) => entry.id === "task-1")?.projectId, "project-2");
      const document = JSON.parse(committed(started)) as { nextIds: Record<string, number> };
      assert.equal(document.nextIds["tasks"], 2, "the accepted create consumed exactly one task id");
      assert.equal(started.store.snapshot().activity?.length, eventsBefore + 1, "exactly one create event is appended");
      assert.equal(lastEvent(started.store)["targetId"], "task-1");

      const onProject = await postJson(started.origin, {
        operation: "get_project",
        arguments: { projectId: "project-1" },
      });
      assert.equal(onProject.status, 200);
      const project = obj(obj(JSON.parse(onProject.body))["result"]);
      assert.deepEqual(obj(project)["tasks"], [], "the corrected task links only to project-2");
    });
  });
});
