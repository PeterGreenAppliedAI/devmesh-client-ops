/**
 * The three hierarchy create operations of the loopback JSON endpoint and the
 * shared MCP catalogue: `create_client`, `create_engagement` and `create_project`.
 *
 * Three scenarios, each in its own fixture (`test/mcp-harness.ts`): a temporary
 * on-disk store, the real loopback route table and the SDK client connected to
 * the child stdio bridge. D1 builds North / Build / Launch from an empty store
 * through the MCP session and then adds work beneath the returned ids; D2 posts
 * three further hierarchy creates through `POST /api/ops` beside a seeded
 * North / Build / Launch and reads the served client page; D3 checks that a bad
 * status is refused with the same wording over HTTP and MCP and leaves the
 * committed workspace byte-for-byte unchanged, then retries with a valid status.
 *
 * The MCP result and every JSON result are compared with the running store's
 * committed snapshot and with the committed `workspace.json`. Pages are read
 * through `test/client-page.ts` and `test/record-page.ts`, so assertions name
 * what a person sees — values, links, status words — and never markup.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Store } from "../src/store.ts";
import { MissingRecordError } from "../src/model.ts";
import { runOperation, type OpsOperationResult, type OpsReply } from "../src/ops-api.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";
import { ClientPage } from "./client-page.ts";
import { readRecord } from "./record-page.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

/** Wait for one write operation's awaitable reply to settle. */
function settle(reply: OpsOperationResult): Promise<OpsReply> {
  return Promise.resolve(reply);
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

/** POST one `{operation, arguments}` envelope with the canonical Origin and JSON media type. */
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
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf8"),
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

/** Call one tool through the MCP session and parse its JSON text block. */
async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

/** Call one tool through the MCP session expecting an error result. */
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

/** Seed North / Build / Launch as client-1 / engagement-1 / project-1. */
async function northBuildLaunch(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
}

/** The last activity event of the snapshot: the create a commit appended. */
function lastEvent(store: Store): Json {
  const activity = store.snapshot().activity ?? [];
  const last = activity[activity.length - 1];
  assert.ok(last !== undefined, "the snapshot carries an activity event");
  return obj(last);
}

/** The ordered create-event triples a snapshot journal carries for the hierarchy. */
function hierarchyEvents(store: Store, fromIndex: number): Json[] {
  const activity = store.snapshot().activity ?? [];
  return activity.slice(fromIndex).map((entry) => ({
    action: entry.action,
    targetKind: entry.targetKind,
    targetId: entry.targetId,
  }));
}

describe("operations: hierarchy create discovery", () => {
  it("advertises the three hierarchy creates with closed string schemas and no internal metadata", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      const listed = await harness.client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Property = {
        readonly type: string;
        readonly description: string;
        readonly allowBlank?: boolean;
        readonly choices?: readonly string[];
      };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schemaOf = (name: string): { readonly tool: (typeof listed.tools)[number]; readonly schema: Schema } => {
        const tool = byName.get(name);
        assert.ok(tool !== undefined, `the tool list includes ${name}`);
        const schema = tool.inputSchema as unknown as Schema;
        assert.equal(schema.type, "object");
        assert.equal(schema.additionalProperties, false, `${name} accepts only declared fields`);
        return { tool, schema };
      };

      const client = schemaOf("create_client");
      assert.deepEqual(Object.keys(client.schema.properties), [
        "name",
        "background",
        "contacts",
        "stakeholders",
        "requirements",
        "objectives",
      ]);
      assert.deepEqual([...client.schema.required], ["name"]);
      for (const key of Object.keys(client.schema.properties)) {
        assert.equal(client.schema.properties[key].type, "string", `create_client ${key} is a string`);
        assert.ok(client.schema.properties[key].description.length > 0, `create_client ${key} is described`);
        assert.equal("choices" in client.schema.properties[key], false, `create_client ${key} forwards no choices`);
      }
      const clientText = JSON.stringify(client.tool);
      assert.match(clientText, /nonblank/, "create_client explains the required name");
      assert.match(clientText, /default/i, "create_client explains its defaults");
      assert.match(clientText, /client-1/, "create_client names the reusable returned id");

      const engagement = schemaOf("create_engagement");
      assert.deepEqual(Object.keys(engagement.schema.properties), ["clientId", "name", "objectives", "status"]);
      assert.deepEqual([...engagement.schema.required], ["clientId", "name"]);
      for (const key of Object.keys(engagement.schema.properties)) {
        assert.equal(engagement.schema.properties[key].type, "string", `create_engagement ${key} is a string`);
        assert.ok(engagement.schema.properties[key].description.length > 0, `create_engagement ${key} is described`);
        assert.equal("choices" in engagement.schema.properties[key], false, "the store validates a supplied status");
      }
      const engagementText = JSON.stringify(engagement.tool);
      for (const word of ["planned", "active", "on_hold", "completed", "Choose a valid status", "Unknown client"]) {
        assert.ok(engagementText.includes(word), `create_engagement discovery names ${word}`);
      }
      assert.match(engagementText, /engagement-1/, "create_engagement names the reusable returned id");
      assert.match(engagementText, /default/i, "create_engagement explains its defaults");

      const project = schemaOf("create_project");
      assert.deepEqual(Object.keys(project.schema.properties), ["engagementId", "name", "objectives", "status"]);
      assert.deepEqual([...project.schema.required], ["engagementId", "name"]);
      for (const key of Object.keys(project.schema.properties)) {
        assert.equal(project.schema.properties[key].type, "string", `create_project ${key} is a string`);
        assert.ok(project.schema.properties[key].description.length > 0, `create_project ${key} is described`);
        assert.equal("choices" in project.schema.properties[key], false, "the store validates a supplied status");
      }
      const projectText = JSON.stringify(project.tool);
      for (const word of ["planned", "active", "on_hold", "completed", "Choose a valid status", "Unknown engagement"]) {
        assert.ok(projectText.includes(word), `create_project discovery names ${word}`);
      }
      assert.match(projectText, /default/i, "create_project explains its defaults");

      // Discovery forwards no internal validation metadata and no placement
      // inference properties: the hierarchy creates name one direct parent.
      for (const entry of [client, engagement, project]) {
        for (const key of Object.keys(entry.schema.properties)) {
          const forwarded = entry.schema.properties[key] as Record<string, unknown>;
          assert.equal("allowBlank" in forwarded, false, `${entry.schema.required[0]} ${key} forwards no allowBlank`);
          assert.equal("choices" in forwarded, false, `${entry.schema.required[0]} ${key} forwards no choices`);
        }
      }
      assert.equal("projectId" in engagement.schema.properties, false, "an engagement names only its client");
      assert.equal("projectId" in project.schema.properties, false, "a project names only its engagement");
      assert.equal("clientId" in project.schema.properties, false, "a project inherits its client through its engagement");
    } finally {
      await harness.close();
    }
  });
});

describe("operations: hierarchy D1 — North / Build / Launch from an empty store over MCP", () => {
  it("chains the returned ids through the catalogue, adds a task beneath them and serves it", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      const created = await callJson(harness, "create_client", { name: "North" });
      const client = obj(created["client"]);
      assert.equal(client["id"], "client-1");
      assert.equal(client["name"], "North");
      assert.equal(client["background"], "");
      assert.equal(client["contacts"], "");
      assert.equal(client["stakeholders"], "");
      assert.equal(client["requirements"], "");
      assert.equal(client["objectives"], "");
      assert.deepEqual(client["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: null,
        project: null,
      });
      const clientId = String(client["id"]);

      const engagementOutcome = await callJson(harness, "create_engagement", { clientId, name: "Build" });
      const engagement = obj(engagementOutcome["engagement"]);
      assert.equal(engagement["id"], "engagement-1");
      assert.equal(engagement["clientId"], clientId);
      assert.equal(engagement["name"], "Build");
      assert.equal(engagement["status"], "planned");
      assert.equal(engagement["objectives"], "");
      assert.deepEqual(engagement["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: null,
      });
      const engagementId = String(engagement["id"]);

      const projectOutcome = await callJson(harness, "create_project", { engagementId, name: "Launch" });
      const project = obj(projectOutcome["project"]);
      assert.equal(project["id"], "project-1");
      assert.equal(project["engagementId"], engagementId);
      assert.equal(project["name"], "Launch");
      assert.equal(project["status"], "planned");
      assert.equal(project["objectives"], "");
      assert.deepEqual(project["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });
      const projectId = String(project["id"]);

      // The three hierarchy creates committed records and one activity event each.
      const snapshot = harness.store.snapshot();
      assert.deepEqual(snapshot.clients.map((entry) => entry.id), ["client-1"]);
      assert.deepEqual(snapshot.engagements.map((entry) => entry.id), ["engagement-1"]);
      assert.deepEqual(snapshot.projects.map((entry) => entry.id), ["project-1"]);
      assert.deepEqual(
        hierarchyEvents(harness.store, 0),
        [
          { action: "create", targetKind: "client", targetId: "client-1" },
          { action: "create", targetKind: "engagement", targetId: "engagement-1" },
          { action: "create", targetKind: "project", targetId: "project-1" },
        ],
        "each hierarchy create appends its own create event",
      );

      // Work beneath the returned project id.
      const taskOutcome = await callJson(harness, "create_task", { projectId, title: "Send draft" });
      const task = obj(taskOutcome["task"]);
      assert.equal(task["id"], "task-1");
      assert.equal(task["projectId"], projectId);
      assert.deepEqual(task["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-1", name: "Build" },
        project: { id: "project-1", name: "Launch" },
      });

      const projectBody = obj(await callJson(harness, "get_project", { projectId }));
      const chainedTask = (projectBody["tasks"] as Json[]).find((entry) => entry["id"] === "task-1");
      assert.ok(chainedTask !== undefined, "the project's task list carries the task created beneath it");
      assert.equal(chainedTask["title"], "Send draft");

      const page = await getHtml(harness.origin, `/projects/${projectId}`);
      assert.ok(page.includes("Send draft"), "the project page shows the task created beneath it");
      const record = readRecord(page);
      assert.equal(record.title(), "Launch");
      assert.equal(record.row("task-1").title, "Send draft");
      assert.equal(record.row("task-1").detailHref, "/tasks/task-1");
    } finally {
      await harness.close();
    }
  });
});

describe("operations: hierarchy D2 — three JSON hierarchy creates beside North / Build / Launch", () => {
  it("commits the returned records, their events and the rendered client page", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      await northBuildLaunch(harness.store);
      const eventsBefore = harness.store.snapshot().activity?.length ?? 0;

      const southReply = await postJson(harness.origin, {
        operation: "create_client",
        arguments: {
          name: "South",
          background: "Pilot",
          contacts: "Sam",
          stakeholders: "Board",
          requirements: "Weekly review",
          objectives: "Grow",
        },
      });
      assert.equal(southReply.status, 200);
      const south = obj(obj(JSON.parse(southReply.body))["result"]);
      const southClient = obj(south["client"]);
      assert.equal(southClient["id"], "client-2");
      assert.equal(southClient["name"], "South");
      assert.equal(southClient["background"], "Pilot");
      assert.equal(southClient["contacts"], "Sam");
      assert.equal(southClient["stakeholders"], "Board");
      assert.equal(southClient["requirements"], "Weekly review");
      assert.equal(southClient["objectives"], "Grow");
      assert.deepEqual(southClient["scope"], {
        client: { id: "client-2", name: "South" },
        engagement: null,
        project: null,
      });

      const discoveryReply = await postJson(harness.origin, {
        operation: "create_engagement",
        arguments: {
          clientId: String(southClient["id"]),
          name: "Discovery",
          objectives: "Map needs",
          status: "active",
        },
      });
      assert.equal(discoveryReply.status, 200);
      const discovery = obj(obj(obj(JSON.parse(discoveryReply.body))["result"])["engagement"]);
      assert.equal(discovery["id"], "engagement-2");
      assert.equal(discovery["clientId"], "client-2");
      assert.equal(discovery["name"], "Discovery");
      assert.equal(discovery["objectives"], "Map needs");
      assert.equal(discovery["status"], "active");
      assert.deepEqual(discovery["scope"], {
        client: { id: "client-2", name: "South" },
        engagement: { id: "engagement-2", name: "Discovery" },
        project: null,
      });

      const prototypeReply = await postJson(harness.origin, {
        operation: "create_project",
        arguments: {
          engagementId: String(discovery["id"]),
          name: "Prototype",
          objectives: "Try design",
          status: "on_hold",
        },
      });
      assert.equal(prototypeReply.status, 200);
      const prototype = obj(obj(obj(JSON.parse(prototypeReply.body))["result"])["project"]);
      assert.equal(prototype["id"], "project-2");
      assert.equal(prototype["engagementId"], "engagement-2");
      assert.equal(prototype["name"], "Prototype");
      assert.equal(prototype["objectives"], "Try design");
      assert.equal(prototype["status"], "on_hold");
      assert.deepEqual(prototype["scope"], {
        client: { id: "client-2", name: "South" },
        engagement: { id: "engagement-2", name: "Discovery" },
        project: { id: "project-2", name: "Prototype" },
      });

      // The committed records carry the same fields, links and ids.
      const snapshot = harness.store.snapshot();
      const storedClient = snapshot.clients.find((entry) => entry.id === "client-2");
      const storedEngagement = snapshot.engagements.find((entry) => entry.id === "engagement-2");
      const storedProject = snapshot.projects.find((entry) => entry.id === "project-2");
      assert.ok(storedClient !== undefined && storedEngagement !== undefined && storedProject !== undefined);
      assert.equal(storedClient.background, "Pilot");
      assert.equal(storedClient.contacts, "Sam");
      assert.equal(storedClient.stakeholders, "Board");
      assert.equal(storedClient.requirements, "Weekly review");
      assert.equal(storedClient.objectives, "Grow");
      assert.equal(storedEngagement.clientId, "client-2");
      assert.equal(storedEngagement.status, "active");
      assert.equal(storedEngagement.objectives, "Map needs");
      assert.equal(storedProject.engagementId, "engagement-2");
      assert.equal(storedProject.status, "on_hold");
      assert.equal(storedProject.objectives, "Try design");
      assert.deepEqual(
        hierarchyEvents(harness.store, eventsBefore),
        [
          { action: "create", targetKind: "client", targetId: "client-2" },
          { action: "create", targetKind: "engagement", targetId: "engagement-2" },
          { action: "create", targetKind: "project", targetId: "project-2" },
        ],
        "one create event apiece is committed with the three records",
      );
      const document = JSON.parse(committed(harness)) as { clients: Json[] };
      assert.deepEqual(
        document.clients.map((entry) => entry["id"]),
        ["client-1", "client-2"],
        "the committed document holds both clients",
      );

      // The served client page shows South's profile, Discovery and Prototype.
      const page = new ClientPage(await getHtml(harness.origin, "/clients/client-2"));
      assert.equal(page.header?.name, "South");
      assert.deepEqual(
        page.profile.map((fact) => [fact.label, fact.value]),
        [
          ["Background", "Pilot"],
          ["Contacts", "Sam"],
          ["Stakeholders", "Board"],
          ["Requirements", "Weekly review"],
          ["Objectives", "Grow"],
        ],
        "the Profile panel prints the five supplied profile values in order",
      );
      const renderedEngagement = page.engagement("engagement-2");
      assert.ok(renderedEngagement !== undefined, "the engagement is rendered under its client");
      assert.equal(renderedEngagement.name, "Discovery");
      assert.equal(renderedEngagement.href, "/engagements/engagement-2");
      assert.equal(renderedEngagement.statusBadge.word, "Active");
      const renderedProject = renderedEngagement.project("project-2");
      assert.ok(renderedProject !== undefined, "the project sits beneath its engagement");
      assert.equal(renderedProject.name, "Prototype");
      assert.equal(renderedProject.href, "/projects/project-2");
      assert.equal(renderedProject.status, "On hold");
    } finally {
      await harness.close();
    }
  });

  it("preserves exact text, keeps empty optionals blank, applies omitted defaults and allows successive engagements", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      await harness.store.createClient({ name: "North" });
      await harness.store.createEngagement({ clientId: "client-1", name: "Build" });

      const firstEngagement = await postJson(harness.origin, {
        operation: "create_engagement",
        arguments: { clientId: "client-1", name: "Sustain", status: "completed" },
      });
      assert.equal(firstEngagement.status, 200, "a second engagement under the same client is accepted");
      assert.equal(obj(obj(obj(JSON.parse(firstEngagement.body))["result"])["engagement"])["id"], "engagement-2");

      // Exact whitespace and line breaks are preserved, not trimmed or collapsed.
      const exact = await postJson(harness.origin, {
        operation: "create_client",
        arguments: {
          name: "  South  ",
          background: "Line one\nLine two",
          contacts: "",
          objectives: "  grow  ",
        },
      });
      assert.equal(exact.status, 200);
      const clientRecord = obj(obj(obj(JSON.parse(exact.body))["result"])["client"]);
      assert.equal(clientRecord["name"], "  South  ", "the name keeps its surrounding spaces");
      assert.equal(clientRecord["background"], "Line one\nLine two", "the background keeps its line break");
      assert.equal(clientRecord["contacts"], "", "a supplied empty optional text stays an empty string");
      assert.equal(clientRecord["objectives"], "  grow  ", "the objectives keep their surrounding spaces");
      const storedClient = harness.store.snapshot().clients.find((entry) => entry.id === "client-2");
      assert.ok(storedClient !== undefined);
      assert.equal(storedClient.name, "  South  ");
      assert.equal(storedClient.background, "Line one\nLine two");
      assert.equal(storedClient.stakeholders, "", "an omitted optional text takes the store default");

      // Omitted status and objectives take their defaults; an explicit empty
      // optional text is stored as the empty string it is.
      const defaults = await postJson(harness.origin, {
        operation: "create_project",
        arguments: { engagementId: "engagement-2", name: "Launch", objectives: "" },
      });
      assert.equal(defaults.status, 200);
      const projectRecord = obj(obj(obj(JSON.parse(defaults.body))["result"])["project"]);
      assert.equal(projectRecord["status"], "planned", "an omitted status defaults to planned");
      assert.equal(projectRecord["objectives"], "", "an explicit empty optional text is stored as the empty string");
      assert.equal(projectRecord["id"], "project-1");
      const storedProject = harness.store.snapshot().projects.find((entry) => entry.id === "project-1");
      assert.ok(storedProject !== undefined);
      assert.equal(storedProject.status, "planned");
      assert.equal(storedProject.objectives, "");

      // A second project under the same engagement resolves its client through it.
      const nested = await postJson(harness.origin, {
        operation: "create_project",
        arguments: { engagementId: "engagement-2", name: "Prototype" },
      });
      assert.equal(nested.status, 200, "a second project under the same engagement is accepted");
      const nestedProject = obj(obj(obj(JSON.parse(nested.body))["result"])["project"]);
      assert.equal(nestedProject["id"], "project-2");
      assert.equal(nestedProject["engagementId"], "engagement-2");
      assert.deepEqual(nestedProject["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-2", name: "Sustain" },
        project: { id: "project-2", name: "Prototype" },
      });
      assert.equal(nestedProject["status"], "planned", "an omitted status takes the store default");
    } finally {
      await harness.close();
    }
  });
});

describe("operations: hierarchy D3 — invalid status refused through HTTP and MCP, then retried", () => {
  it("answers Choose a valid status on both transports, changes nothing, then accepts active", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      await harness.store.createClient({ name: "North" });
      await harness.store.createEngagement({ clientId: "client-1", name: "Build" });
      assert.equal(harness.store.snapshot().projects.length, 0, "the workspace starts with zero projects");
      const before = JSON.stringify(harness.store.snapshot());
      const documentBefore = committed(harness);
      const eventsBefore = harness.store.snapshot().activity?.length ?? 0;

      const refused = await postJson(harness.origin, {
        operation: "create_project",
        arguments: { engagementId: "engagement-1", name: "Launch", status: "paused" },
      });
      assert.equal(refused.status, 400);
      assert.deepEqual(JSON.parse(refused.body), { error: "Choose a valid status" });
      assert.equal(JSON.stringify(harness.store.snapshot()), before, "the refusal leaves the snapshot unchanged");
      assert.equal(committed(harness), documentBefore, "the refusal leaves the committed document unchanged");

      const text = await callError(harness, "create_project", {
        engagementId: "engagement-1",
        name: "Launch",
        status: "paused",
      });
      assert.equal(text, "Choose a valid status", "the MCP refusal carries the same readable reason");
      assert.equal(JSON.stringify(harness.store.snapshot()), before, "the MCP refusal leaves the snapshot unchanged");
      assert.equal(committed(harness), documentBefore, "the MCP refusal leaves the committed document unchanged");
      assert.equal(harness.store.snapshot().activity?.length, eventsBefore, "no refusal appends an activity event");

      const retried = await callJson(harness, "create_project", {
        engagementId: "engagement-1",
        name: "Launch",
        status: "active",
      });
      const project = obj(retried["project"]);
      assert.equal(project["id"], "project-1");
      assert.equal(project["status"], "active");
      assert.equal(project["engagementId"], "engagement-1");
      assert.equal(lastEvent(harness.store)["targetId"], "project-1");
      assert.equal(harness.store.snapshot().projects[0].status, "active");
    } finally {
      await harness.close();
    }
  });
});

describe("operations: hierarchy refusals leave the workspace exactly as it was", () => {
  it("refuses blank names, invalid statuses, bad parents, archived parents, extra fields and wrong types", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      const store = harness.store;
      await northBuildLaunch(store);
      await store.createClient({ name: "South" });
      await store.createEngagement({ clientId: "client-2", name: "Elsewhere" });
      const before = JSON.stringify(store.snapshot());
      const documentBefore = committed(harness);
      const eventsBefore = store.snapshot().activity?.length ?? 0;

      const send = (payload: unknown) => postJson(harness.origin, payload);

      // Blank hierarchy names: whitespace-only and empty alike, translated once.
      for (const [operation, args] of [
        ["create_client", { name: "   " }],
        ["create_client", { name: "" }],
        ["create_engagement", { clientId: "client-1", name: " \t " }],
        ["create_project", { engagementId: "engagement-1", name: "\n" }],
      ] as const) {
        const reply = await send({ operation, arguments: args });
        assert.equal(reply.status, 400, `${operation} refuses a blank name`);
        assert.deepEqual(JSON.parse(reply.body), { error: "Name is required" });
      }

      // Empty and unknown statuses on both hierarchy families.
      for (const [operation, args] of [
        ["create_engagement", { clientId: "client-1", name: "Build", status: "" }],
        ["create_engagement", { clientId: "client-1", name: "Build", status: "paused" }],
        ["create_project", { engagementId: "engagement-1", name: "Launch", status: "" }],
        ["create_project", { engagementId: "engagement-1", name: "Launch", status: "in_progress" }],
      ] as const) {
        const reply = await send({ operation, arguments: args });
        assert.equal(reply.status, 400, `${operation} refuses ${JSON.stringify(args)}`);
        assert.deepEqual(JSON.parse(reply.body), { error: "Choose a valid status" });
      }

      // Missing and blank parent arguments stay on the existing argument rules.
      const missingClient = await send({ operation: "create_engagement", arguments: { name: "Build" } });
      assert.equal(missingClient.status, 400);
      assert.deepEqual(JSON.parse(missingClient.body), { error: "Missing argument: clientId." });
      const missingEngagement = await send({ operation: "create_project", arguments: { name: "Launch" } });
      assert.equal(missingEngagement.status, 400);
      assert.deepEqual(JSON.parse(missingEngagement.body), { error: "Missing argument: engagementId." });
      const missingName = await send({ operation: "create_client", arguments: {} });
      assert.equal(missingName.status, 400);
      assert.deepEqual(JSON.parse(missingName.body), { error: "Missing argument: name." });
      const blankClientId = await send({ operation: "create_engagement", arguments: { clientId: "   ", name: "Build" } });
      assert.equal(blankClientId.status, 400);
      assert.deepEqual(JSON.parse(blankClientId.body), { error: "Argument clientId must not be blank." });
      const blankEngagementId = await send({
        operation: "create_project",
        arguments: { engagementId: "   ", name: "Launch" },
      });
      assert.equal(blankEngagementId.status, 400);
      assert.deepEqual(JSON.parse(blankEngagementId.body), { error: "Argument engagementId must not be blank." });

      // Unknown and whitespace-padded parent ids are 404s naming the family.
      for (const [operation, args, reason] of [
        ["create_engagement", { clientId: "client-77", name: "Build" }, "Unknown client client-77."],
        ["create_engagement", { clientId: " client-1 ", name: "Build" }, "Unknown client  client-1 ."],
        ["create_project", { engagementId: "engagement-77", name: "Launch" }, "Unknown engagement engagement-77."],
        ["create_project", { engagementId: "engagement-1 ", name: "Launch" }, "Unknown engagement engagement-1 ."],
      ] as const) {
        const reply = await send({ operation, arguments: args });
        assert.equal(reply.status, 404, `${operation} refuses ${JSON.stringify(args)}`);
        assert.deepEqual(JSON.parse(reply.body), { error: reason });
      }

      // Unsupported fields of every kind are refused individually.
      for (const [operation, args, field] of [
        ["create_client", { name: "New", id: "client-9" }, "id"],
        ["create_client", { name: "New", archived: true }, "archived"],
        ["create_engagement", { clientId: "client-1", name: "New", engagementId: "engagement-1" }, "engagementId"],
        ["create_engagement", { clientId: "client-1", name: "New", projectId: "project-1" }, "projectId"],
        ["create_project", { engagementId: "engagement-1", name: "New", clientId: "client-1" }, "clientId"],
        ["create_project", { engagementId: "engagement-1", name: "New", status: "active", title: "x" }, "title"],
      ] as const) {
        const reply = await send({ operation, arguments: args });
        assert.equal(reply.status, 400, `${operation} refuses ${field}`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Unknown argument: ${field}.` });
      }

      // Wrong scalar types are refused before any handler runs.
      for (const [operation, args, key] of [
        ["create_client", { name: 7 }, "name"],
        ["create_client", { name: "New", background: false }, "background"],
        ["create_engagement", { clientId: "client-1", name: "New", status: null }, "status"],
        ["create_project", { engagementId: "engagement-1", name: "New", objectives: 3 }, "objectives"],
      ] as const) {
        const reply = await send({ operation, arguments: args });
        assert.equal(reply.status, 400, `${operation} refuses a non-string ${key}`);
        assert.deepEqual(JSON.parse(reply.body), { error: `Argument ${key} must be a string.` });
      }

      assert.equal(JSON.stringify(store.snapshot()), before, "every refusal leaves the snapshot unchanged");
      assert.equal(committed(harness), documentBefore, "every refusal leaves the committed document unchanged");
      assert.equal(store.snapshot().activity?.length, eventsBefore, "no refusal appends an activity event");
      assert.equal(store.snapshot().projects.length, 1, "no refused create allocated a project");

      // A directly archived parent is refused, and so is an engagement beneath
      // an archived client; restoring both makes the same request succeed.
      await store.setArchived("client", "client-2", true);
      const hiddenClient = await send({ operation: "create_engagement", arguments: { clientId: "client-2", name: "Next" } });
      assert.equal(hiddenClient.status, 404, "an archived client hides its engagements");
      assert.deepEqual(JSON.parse(hiddenClient.body), { error: "Unknown client client-2." });
      const underArchived = await send({ operation: "create_project", arguments: { engagementId: "engagement-2", name: "Next" } });
      assert.equal(underArchived.status, 404, "an engagement under an archived client is hidden");
      assert.deepEqual(JSON.parse(underArchived.body), { error: "Unknown engagement engagement-2." });
      // A directly archived parent is refused too: an engagement carrying its
      // own flag hides itself, so no project can be created beneath it.
      await store.setArchived("client", "client-2", false);
      await store.setArchived("engagement", "engagement-1", true);
      const archivedParent = JSON.stringify(store.snapshot());
      const archivedDocument = committed(harness);
      const directEngagement = await send({
        operation: "create_project",
        arguments: { engagementId: "engagement-1", name: "Next" },
      });
      assert.equal(directEngagement.status, 404, "a directly archived engagement is hidden");
      assert.deepEqual(JSON.parse(directEngagement.body), { error: "Unknown engagement engagement-1." });
      assert.equal(JSON.stringify(store.snapshot()), archivedParent, "the archived refusal leaves the archive state unchanged");
      assert.equal(committed(harness), archivedDocument, "the archived refusal leaves the committed document unchanged");

      // A directly archived client hides its engagement from every new project.
      await store.setArchived("engagement", "engagement-1", false);
      await store.setArchived("client", "client-1", true);
      const hiddenClientProject = await send({
        operation: "create_project",
        arguments: { engagementId: "engagement-1", name: "Next" },
      });
      assert.equal(hiddenClientProject.status, 404, "an archived client hides its engagement");
      assert.deepEqual(JSON.parse(hiddenClientProject.body), { error: "Unknown engagement engagement-1." });

      await store.setArchived("client", "client-1", false);
      const accepted = await send({ operation: "create_project", arguments: { engagementId: "engagement-1", name: "Next" } });
      assert.equal(accepted.status, 200, "restoring the parents makes the create succeed");
      assert.equal(obj(obj(obj(JSON.parse(accepted.body))["result"])["project"])["id"], "project-2");
      assert.equal(store.snapshot().projects.find((entry) => entry.id === "project-2")?.name, "Next");
    } finally {
      await harness.close();
    }
  });

  it("keeps the generic not-found and failure mappings and refuses unknown operations", async () => {
    const harness = await startHarness();
    opened.push(harness);
    try {
      const store = harness.store;
      await northBuildLaunch(store);

      const unknown = await postJson(harness.origin, {
        operation: "create_area",
        arguments: { name: "New" },
      });
      assert.equal(unknown.status, 400);
      assert.deepEqual(JSON.parse(unknown.body), { error: "Unknown operation." });

      // Any other missing-record failure keeps the generic not-found reason.
      const failing = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "createProject") {
            return () => Promise.reject(new MissingRecordError("project store is missing at /tmp/secret"));
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
      const pending = runOperation(
        failing,
        () => new Date(),
        Buffer.from(
          JSON.stringify({ operation: "create_project", arguments: { engagementId: "engagement-1", name: "Launch" } }),
        ),
      );
      assert.throws(() => Reflect.get(pending, "status"), "the status is guarded until the write settles");
      assert.throws(() => Reflect.get(pending, "body"), "the body is guarded until the write settles");
      const settled = await settle(pending);
      assert.equal(settled.status, 404);
      assert.deepEqual(JSON.parse(settled.body), { error: "Not found." });
      assert.equal(settled.body.includes("/tmp/secret"), false);

      // Any other failure answers 500 with the fixed generic reason.
      const unexpected = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === "createClient") {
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
          Buffer.from(JSON.stringify({ operation: "create_client", arguments: { name: "New" } })),
        ),
      );
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: "An unexpected error occurred." });
      assert.equal(failed.body.includes("workspace.json"), false);
    } finally {
      await harness.close();
    }
  });
});
