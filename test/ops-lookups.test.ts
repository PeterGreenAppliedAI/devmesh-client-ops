/**
 * The four lookup operations over the running web application: one real MCP
 * stdio session (`test/mcp-harness.ts`) drives the child bridge, and direct
 * JSON POST requests to the same loopback endpoint are read independently.
 *
 * The workspace holds two same-named hierarchies (North and South, each with a
 * Build engagement and a Launch project), an archived engagement of South's, an
 * archived sibling project of North's, projectless work, a done task, a closed
 * item, a meeting under the archived sibling project and a meeting under the
 * sibling engagement. Every read is checked against the committed snapshot,
 * which must stay byte-identical across every read and refusal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

/** One JSON object read from a reply. */
type Json = Record<string, unknown>;

/** One JSON object, asserting the value is one. */
function obj(value: unknown): Json {
  return value as Json;
}

/** One JSON array of objects, asserting the value is one. */
function list(value: unknown): readonly Json[] {
  return value as readonly Json[];
}

/** The ids of one JSON array, in the order the operations returned them. */
function ids(value: unknown): readonly string[] {
  return list(value).map((item) => item["id"] as string);
}

/** The one object with this id from a JSON array, asserting it is present. */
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

/** One raw reply from the loopback JSON endpoint. */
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
        host: url.hostname,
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

/** POST one operation directly and return its status and parsed envelope. */
async function postOp(
  origin: string,
  operation: string,
  args: Record<string, unknown>,
): Promise<{ readonly status: number; readonly envelope: Json; readonly reply: RawReply }> {
  const reply = await postJson(origin, { operation, arguments: args });
  return { status: reply.status, envelope: obj(JSON.parse(reply.body)), reply };
}

/** Call one operation through the MCP session and parse its JSON text block. */
async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<unknown> {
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

/** Read the committed workspace document: the independent view of the store. */
function committed(harness: McpHarness): string {
  return readFileSync(join(harness.directory, "workspace.json"), "utf8");
}

/** Seed the two same-named hierarchies and the specified work. */
async function seed(harness: { readonly store: McpHarness["store"] }): Promise<void> {
  const store = harness.store;
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-1", name: "Build" });
  await store.createEngagement({ clientId: "client-2", name: "Build" });
  await store.createEngagement({ clientId: "client-2", name: "Archived stream" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createProject({ engagementId: "engagement-2", name: "Launch" });
  await store.createProject({ engagementId: "engagement-1", name: "Sibling" });
  await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Direct work" });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Done work",
    status: "done",
  });
  await store.createTask({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-3",
    title: "Sibling work",
  });
  await store.createItem({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    kind: "decision",
    title: "Closed decision",
    state: "closed",
  });
  await store.createMeeting({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    title: "Review",
    date: "2026-12-18",
    notes: "Send draft",
  });
  await store.createMeeting({
    clientId: "client-2",
    engagementId: "engagement-2",
    projectId: "project-2",
    title: "South review",
    date: "2026-12-19",
    notes: "South notes",
  });
  await store.createMeeting({
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-3",
    title: "Sibling meeting",
    date: "2026-12-20",
    notes: "Hidden with its project",
  });
  await store.setArchived("project", "project-3", true);
  await store.setArchived("engagement", "engagement-3", true);
}

describe("operations: lookups by exact stored id", () => {
  const harnesses: McpHarness[] = [];

  after(async () => {
    for (const owned of harnesses) await owned.close();
  });

  it("advertises the four lookups with closed single-id schemas and discovery descriptions", async () => {
    const started = await startHarness();
    harnesses.push(started);
    const listed = await started.client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    for (const name of ["list_clients", "get_client", "get_engagement", "get_project", "get_meeting"]) {
      assert.ok(names.includes(name), `the tool list includes ${name}`);
    }
    const expectations: readonly [string, string, RegExp][] = [
      ["get_client", "clientId", /list_clients/],
      ["get_engagement", "engagementId", /get_client/],
      ["get_project", "projectId", /get_client/],
      ["get_meeting", "meetingId", /get_engagement|get_project/],
    ];
    for (const [name, property, discovery] of expectations) {
      const tool = listed.tools.find((item) => item.name === name);
      assert.ok(tool !== undefined, `${name} is advertised`);
      const schema = tool.inputSchema as unknown as {
        readonly type: string;
        readonly properties: Record<string, { readonly type: string }>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      assert.equal(schema.type, "object");
      assert.deepEqual(Object.keys(schema.properties), [property], `${name} takes one property`);
      assert.equal(schema.properties[property].type, "string");
      assert.deepEqual(schema.required, [property], `${name} requires ${property}`);
      assert.equal(schema.additionalProperties, false, `${name} takes no other property`);
      assert.match(tool.description ?? "", discovery, `${name} names where its id comes from`);
    }
  });

  it("D1: get_client returns North's profile, its engagement and its project with named scopes", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const viaMcp = obj(await callJson(started, "get_client", { clientId: "client-1" }));
    const direct = await postOp(started.origin, "get_client", { clientId: "client-1" });
    assert.equal(direct.status, 200);
    assert.equal(direct.reply.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(direct.reply.headers["cache-control"], "no-store");
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "the MCP value and the direct JSON value agree");

    assert.deepEqual(Object.keys(viaMcp).sort(), ["client", "engagements", "projects"]);
    const client = obj(viaMcp["client"]);
    assert.deepEqual(client, {
      id: "client-1",
      name: "North",
      background: "",
      contacts: "",
      stakeholders: "",
      requirements: "",
      objectives: "",
      hourlyRate: null,
      scope: { client: { id: "client-1", name: "North" }, engagement: null, project: null },
    });
    assert.deepEqual(ids(viaMcp["engagements"]), ["engagement-1"], "only North's visible engagement is returned");
    assert.deepEqual(ids(viaMcp["projects"]), ["project-1"], "only the visible projects of those engagements are returned");

    const project = one(viaMcp["projects"], "project-1");
    assert.equal(project["engagementId"], "engagement-1", "the project-to-engagement link stays explicit");
    assert.equal(project["name"], "Launch");
    assert.equal(project["objectives"], "");
    assert.equal(project["status"], "planned");
    assert.deepEqual(project["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });

    const engagement = one(viaMcp["engagements"], "engagement-1");
    assert.equal(engagement["clientId"], "client-1");
    assert.equal(engagement["name"], "Build");
    assert.equal(engagement["status"], "planned");
    assert.deepEqual(engagement["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    });

    for (const hidden of ["client-2", "engagement-2", "engagement-3", "project-2", "project-3"]) {
      assert.equal(
        JSON.stringify(viaMcp).includes(`"${hidden}"`),
        false,
        `North's client result names no sibling record ${hidden}`,
      );
    }
  });

  it("D1: South's same-named hierarchy stays isolated and hides its archived engagement", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const south = obj(await callJson(started, "get_client", { clientId: "client-2" }));
    assert.equal(obj(south["client"])["name"], "South");
    assert.deepEqual(ids(south["engagements"]), ["engagement-2"], "the archived engagement is excluded");
    assert.deepEqual(ids(south["projects"]), ["project-2"]);
    assert.equal(one(south["projects"], "project-2")["name"], "Launch");
    assert.equal(one(south["engagements"], "engagement-2")["name"], "Build");
    assert.deepEqual(one(south["projects"], "project-2")["scope"], {
      client: { id: "client-2", name: "South" },
      engagement: { id: "engagement-2", name: "Build" },
      project: { id: "project-2", name: "Launch" },
    });
  });

  it("D2: get_engagement returns its projects, direct work and project work", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const viaMcp = obj(await callJson(started, "get_engagement", { engagementId: "engagement-1" }));
    const direct = await postOp(started.origin, "get_engagement", { engagementId: "engagement-1" });
    assert.equal(direct.status, 200);
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "the MCP value and the direct JSON value agree");

    assert.deepEqual(Object.keys(viaMcp).sort(), ["engagement", "items", "meetings", "projects", "tasks"]);
    assert.deepEqual(obj(viaMcp["engagement"])["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    });
    assert.deepEqual(ids(viaMcp["projects"]), ["project-1"], "the archived sibling project is excluded");
    assert.deepEqual(ids(viaMcp["tasks"]), ["task-1", "task-2"], "undated tasks keep selector order");
    assert.deepEqual(ids(viaMcp["items"]), ["item-1"], "a closed item stays in the engagement's work");
    assert.deepEqual(ids(viaMcp["meetings"]), ["meeting-1"], "the archived project's meeting is hidden");

    const taskOne = one(viaMcp["tasks"], "task-1");
    assert.equal("projectId" in taskOne, false, "projectless work carries no projectId");
    assert.equal("archived" in taskOne, false, "an active task carries no archived field");
    assert.equal("dueDate" in taskOne, false, "an undated task carries no dueDate");
    assert.equal(taskOne["status"], "open");
    assert.equal(taskOne["priority"], "normal");
    assert.equal(taskOne["owner"], "");
    assert.equal(taskOne["context"], "");
    assert.deepEqual(taskOne["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    });
    assert.equal(obj(taskOne["scope"])["project"], null, "a projectless task has a null project scope");

    const taskTwo = one(viaMcp["tasks"], "task-2");
    assert.equal(taskTwo["status"], "done", "a done task is retained with its stored enum token");
    assert.equal(taskTwo["projectId"], "project-1");
    assert.deepEqual(obj(taskTwo["scope"])["project"], { id: "project-1", name: "Launch" });

    const item = one(viaMcp["items"], "item-1");
    assert.equal(item["kind"], "decision");
    assert.equal(item["state"], "closed");
    assert.equal(item["projectId"], "project-1");
    assert.equal(item["context"], "");
    assert.deepEqual(item["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
  });

  it("D2: get_engagement keeps its group keys when an engagement has no work of its own", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const result = obj(await callJson(started, "get_engagement", { engagementId: "engagement-2" }));
    assert.equal(obj(result["engagement"])["name"], "Build");
    assert.deepEqual(ids(result["projects"]), ["project-2"]);
    assert.deepEqual(result["tasks"], [], "an engagement with no direct task answers an empty task group");
    assert.deepEqual(result["items"], [], "an engagement with no item answers an empty item group");
    assert.deepEqual(ids(result["meetings"]), ["meeting-2"]);
    assert.deepEqual(obj(one(result["meetings"], "meeting-2")["scope"]), {
      client: { id: "client-2", name: "South" },
      engagement: { id: "engagement-2", name: "Build" },
      project: { id: "project-2", name: "Launch" },
    });
  });

  it("D2: get_project returns only the work linked to that exact project", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const viaMcp = obj(await callJson(started, "get_project", { projectId: "project-1" }));
    const direct = await postOp(started.origin, "get_project", { projectId: "project-1" });
    assert.equal(direct.status, 200);
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]), "the MCP value and the direct JSON value agree");

    assert.deepEqual(Object.keys(viaMcp).sort(), ["items", "meetings", "project", "tasks"]);
    assert.deepEqual(ids(viaMcp["tasks"]), ["task-2"], "the projectless task and the archived project's task stay out");
    assert.deepEqual(ids(viaMcp["items"]), ["item-1"]);
    assert.deepEqual(ids(viaMcp["meetings"]), ["meeting-1"]);
    const project = obj(viaMcp["project"]);
    assert.equal(project["id"], "project-1");
    assert.equal(project["engagementId"], "engagement-1");
    assert.deepEqual(project["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });
  });

  it("D3: get_meeting returns the stored title, date, notes and named scope", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const viaMcp = obj(await callJson(started, "get_meeting", { meetingId: "meeting-1" }));
    const direct = await postOp(started.origin, "get_meeting", { meetingId: "meeting-1" });
    assert.equal(direct.status, 200);
    assert.deepEqual(viaMcp, obj(direct.envelope["result"]));
    assert.deepEqual(viaMcp, {
      meeting: {
        id: "meeting-1",
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-1",
        title: "Review",
        date: "2026-12-18",
        notes: "Send draft",
        scope: {
          client: { id: "client-1", name: "North" },
          engagement: { id: "engagement-1", name: "Build" },
          project: { id: "project-1", name: "Launch" },
        },
      },
    });
  });

  it("D3: an unknown meeting is refused through both interfaces and the stored meeting stays readable", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const message = await callError(started, "get_meeting", { meetingId: "meeting-99" });
    assert.equal(message, "Unknown meeting meeting-99.");
    const direct = await postOp(started.origin, "get_meeting", { meetingId: "meeting-99" });
    assert.equal(direct.status, 404);
    assert.equal(direct.reply.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(direct.reply.headers["cache-control"], "no-store");
    assert.deepEqual(direct.envelope, { error: "Unknown meeting meeting-99." });

    const again = obj(await callJson(started, "get_meeting", { meetingId: "meeting-1" }));
    assert.equal(obj(again["meeting"])["title"], "Review", "the original meeting is still readable");
  });

  it("refuses unknown and effectively archived targets of every family with the family reason", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const cases: readonly [string, string, string, string][] = [
      ["get_client", "clientId", "client-99", "Unknown client client-99."],
      ["get_engagement", "engagementId", "engagement-99", "Unknown engagement engagement-99."],
      ["get_engagement", "engagementId", "engagement-3", "Unknown engagement engagement-3."],
      ["get_project", "projectId", "project-99", "Unknown project project-99."],
      ["get_project", "projectId", "project-3", "Unknown project project-3."],
      ["get_meeting", "meetingId", "meeting-99", "Unknown meeting meeting-99."],
      ["get_meeting", "meetingId", "meeting-3", "Unknown meeting meeting-3."],
    ];
    for (const [operation, property, id, reason] of cases) {
      const message = await callError(started, operation, { [property]: id });
      assert.equal(message, reason, `${operation} names its family in lowercase`);
      const direct = await postOp(started.origin, operation, { [property]: id });
      assert.equal(direct.status, 404, `${operation} answers 404 for ${id}`);
      assert.deepEqual(direct.envelope, { error: reason });
    }
    assert.equal(committed(started).includes("Sibling meeting"), true, "the hidden meeting stays stored");
  });

  it("refuses missing, unknown, non-string and blank arguments with HTTP 400", async () => {
    const started = await startHarness();
    harnesses.push(started);
    const invalid: readonly [string, Record<string, unknown>, string][] = [
      ["get_client", {}, "Missing argument: clientId."],
      ["get_client", { clientId: 7 }, "Argument clientId must be a string."],
      ["get_client", { clientId: "client-1", archive: true }, "Unknown argument: archive."],
      ["get_client", { clientId: "" }, "Argument clientId must not be blank."],
      ["get_client", { clientId: "   " }, "Argument clientId must not be blank."],
      ["get_engagement", { engagementId: " " }, "Argument engagementId must not be blank."],
      ["get_project", { projectId: "\t" }, "Argument projectId must not be blank."],
      ["get_meeting", { meetingId: " \n " }, "Argument meetingId must not be blank."],
    ];
    for (const [operation, args, reason] of invalid) {
      const direct = await postOp(started.origin, operation, args);
      assert.equal(direct.status, 400, `${operation} with ${JSON.stringify(args)} is a bad request`);
      assert.deepEqual(direct.envelope, { error: reason });
      const message = await callError(started, operation, args);
      assert.equal(message, reason, `${operation} forwards the same reason over MCP`);
    }
    const unknown = await postOp(started.origin, "get_client ", {});
    assert.equal(unknown.status, 400, "a name that is not in the catalogue is refused");
    assert.deepEqual(unknown.envelope, { error: "Unknown operation." });
  });

  it("resolves names from the current snapshot after an edit and leaves the committed state untouched", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const beforeEdit = committed(started);
    await started.store.updateProject("project-1", { name: "Launch Renamed" });
    const afterEdit = committed(started);
    assert.notEqual(afterEdit, beforeEdit, "the edit is committed");

    const client = obj(await callJson(started, "get_client", { clientId: "client-1" }));
    assert.equal(one(client["projects"], "project-1")["name"], "Launch Renamed");
    assert.deepEqual(obj(one(client["projects"], "project-1")["scope"])["project"], {
      id: "project-1",
      name: "Launch Renamed",
    });
    const engagement = obj(await callJson(started, "get_engagement", { engagementId: "engagement-1" }));
    assert.deepEqual(obj(one(engagement["tasks"], "task-2")["scope"])["project"], {
      id: "project-1",
      name: "Launch Renamed",
    });
    const project = obj(await callJson(started, "get_project", { projectId: "project-1" }));
    assert.equal(obj(project["project"])["name"], "Launch Renamed");
    const meeting = obj(await callJson(started, "get_meeting", { meetingId: "meeting-1" }));
    assert.deepEqual(obj(meeting["meeting"])["scope"], {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch Renamed" },
    });
    const direct = await postOp(started.origin, "get_project", { projectId: "project-1" });
    assert.equal(obj(obj(direct.envelope["result"])["project"])["name"], "Launch Renamed");

    await started.store.updateProject("project-1", { name: "Launch" });
    const beforeReads = committed(started);
    await postOp(started.origin, "get_client", { clientId: "client-1" });
    await postOp(started.origin, "get_engagement", { engagementId: "engagement-1" });
    await postOp(started.origin, "get_project", { projectId: "project-1" });
    await postOp(started.origin, "get_meeting", { meetingId: "meeting-1" });
    await postOp(started.origin, "get_meeting", { meetingId: "meeting-99" });
    await started.client.callTool({ name: "get_client", arguments: { clientId: "client-1" } });
    await started.client.callTool({ name: "get_engagement", arguments: { engagementId: "engagement-1" } });
    await started.client.callTool({ name: "get_project", arguments: { projectId: "project-3" } });
    await started.client.callTool({ name: "get_project", arguments: { projectId: "  " } });
    assert.equal(committed(started), beforeReads, "reads and refusals leave the committed workspace unchanged");

    const snapshot = started.store.snapshot();
    assert.equal(snapshot.tasks.length, 3, "no work record was created by a read");
    assert.equal(snapshot.meetings.length, 3, "the meeting collection is unchanged");
    assert.equal(snapshot.meetings.filter((item) => item.id === "meeting-1")[0].notes, "Send draft");
  });

  it("keeps transcript, journal and storage data out of every lookup result", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    const results: readonly unknown[] = [
      await callJson(started, "get_client", { clientId: "client-1" }),
      await callJson(started, "get_engagement", { engagementId: "engagement-1" }),
      await callJson(started, "get_project", { projectId: "project-1" }),
      await callJson(started, "get_meeting", { meetingId: "meeting-1" }),
    ];
    const forbidden = ["transcripts", "activity", "sources", "exports", "files", "download", "originals", "storage"];
    for (const result of results) {
      const text = JSON.stringify(result);
      for (const key of forbidden) {
        assert.equal(text.includes(`"${key}"`), false, `a lookup reply carries no ${key}`);
      }
    }
    const snapshot = started.store.snapshot();
    assert.ok((snapshot.activity ?? []).length > 0, "the journal exists in the store and stays out of replies");
  });

  it("D1-D3: reports stored and applicable hourly rates in both hierarchy lookups", async () => {
    const started = await startHarness();
    harnesses.push(started);
    await seed(started);
    await started.store.updateClient("client-2", { hourlyRate: 32 });

    const south = obj(await callJson(started, "get_client", { clientId: "client-2" }));
    assert.equal(obj(south["client"])["hourlyRate"], 32, "South's own stored rate is reported");
    const southBuild = one(south["engagements"], "engagement-2");
    assert.equal(southBuild["hourlyRate"], null, "an unpriced South engagement keeps its own rate unset");
    assert.equal(southBuild["applicableRate"], 32, "and inherits South's stored rate");
    assert.equal(southBuild["rateSource"], "client", "naming the client as the source");

    const readEngagement = async (): Promise<{ readonly nested: Json; readonly direct: Json }> => ({
      nested: one(obj(await callJson(started, "get_client", { clientId: "client-1" }))["engagements"], "engagement-1"),
      direct: obj(obj(await callJson(started, "get_engagement", { engagementId: "engagement-1" }))["engagement"]),
    });

    // D3: neither record is priced.
    const before = committed(started);
    const activity = started.store.snapshot().activity ?? [];
    const unpriced = obj(await callJson(started, "get_client", { clientId: "client-1" }));
    assert.equal(obj(unpriced["client"])["hourlyRate"], null, "an unpriced client reports a null own rate");
    for (const detail of Object.values(await readEngagement())) {
      assert.equal(detail["hourlyRate"], null);
      assert.equal(detail["applicableRate"], null);
      assert.equal(detail["rateSource"], null);
    }
    assert.equal(committed(started), before, "the lookups leave the committed workspace unchanged");
    assert.deepEqual(started.store.snapshot().activity ?? [], activity, "the lookups append no activity");

    // D1: the client is priced and the engagement is not, so the client rate inherits.
    await started.store.updateClient("client-1", { hourlyRate: 120 });
    const inheritedClient = obj(await callJson(started, "get_client", { clientId: "client-1" }));
    assert.equal(obj(inheritedClient["client"])["hourlyRate"], 120, "the client reports its own stored rate");
    assert.equal(one(inheritedClient["engagements"], "engagement-1")["hourlyRate"], null);
    for (const detail of Object.values(await readEngagement())) {
      assert.equal(detail["hourlyRate"], null, "the engagement's own rate stays unset");
      assert.equal(detail["applicableRate"], 120, "the client rate applies to a new entry");
      assert.equal(detail["rateSource"], "client");
    }

    // D2: an explicit engagement zero wins over the client rate.
    await started.store.updateEngagement("engagement-1", { hourlyRate: 0 });
    for (const detail of Object.values(await readEngagement())) {
      assert.equal(detail["hourlyRate"], 0, "an explicit zero is a stored rate");
      assert.equal(detail["applicableRate"], 0, "and it applies to a new entry");
      assert.equal(detail["rateSource"], "engagement");
    }

    // An own price equal to the client's still names the engagement as the source.
    await started.store.updateEngagement("engagement-1", { hourlyRate: 120 });
    const equal = one(obj(await callJson(started, "get_client", { clientId: "client-1" }))["engagements"], "engagement-1");
    assert.equal(equal["hourlyRate"], 120);
    assert.equal(equal["applicableRate"], 120);
    assert.equal(equal["rateSource"], "engagement", "an own rate equal to the client's is still the engagement's");

    // Clearing both prices returns to the unpriced state.
    await started.store.updateEngagement("engagement-1", { hourlyRate: null });
    await started.store.updateClient("client-1", { hourlyRate: null });
    assert.equal(obj(obj(await callJson(started, "get_client", { clientId: "client-1" }))["client"])["hourlyRate"], null);
    for (const detail of Object.values(await readEngagement())) {
      assert.equal(detail["applicableRate"], null, "clearing both prices leaves no applicable rate");
      assert.equal(detail["rateSource"], null);
    }
  });
});
