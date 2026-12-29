/**
 * The read consolidation: one fresh `{ id, name }` identity projection shared by
 * clients, engagements and projects, and one due-filter delegation where
 * `selectDueTasks` alone reads the owner and client filters and only the
 * engagement and project ids narrow its groups.
 *
 * Everything here runs on detached, hand-built typed snapshots rather than a
 * running server, so the due filter object can be instrumented with counting
 * getters and the returned identities compared by reference.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import ts from "typescript";
import { selectDueTasks } from "../src/dashboard.ts";
import { taskInScope, type BoardScope } from "../src/kanban.ts";
import type { Client, Engagement, Project, Task } from "../src/model.ts";
import { OPS_MISSING } from "../src/ops-lookups.ts";
import { lookupClient, lookupProject, type OpsProjectResult } from "../src/ops-lookups.ts";
import { clientIdentity, type OpsClientDetail, type OpsScope, type OpsTaskDetail } from "../src/ops-records.ts";
import { listDueTasks, listOpenTasks, type TaskQueryFilters } from "../src/ops-queries.ts";
import type { Snapshot } from "../src/store.ts";

/** One client record with every profile field filled and the stored spelling. */
function client(id: string, name: string): Client {
  return {
    id,
    name,
    background: `background of ${name}`,
    contacts: `contacts of ${name}`,
    stakeholders: `stakeholders of ${name}`,
    requirements: `requirements of ${name}`,
    objectives: `objectives of ${name}`,
  };
}

function engagement(id: string, clientId: string, name: string): Engagement {
  return { id, clientId, name, objectives: "", status: "active" };
}

function project(id: string, engagementId: string, name: string): Project {
  return { id, engagementId, name, objectives: "", status: "active" };
}

function task(
  id: string,
  clientId: string,
  engagementId: string,
  options: { readonly projectId?: string; readonly owner?: string; readonly dueDate?: string; readonly status?: Task["status"] } = {},
): Task {
  return {
    id,
    clientId,
    engagementId,
    ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
    title: `Task ${id}`,
    status: options.status ?? "open",
    priority: "normal",
    owner: options.owner ?? "Mira",
    ...(options.dueDate === undefined ? {} : { dueDate: options.dueDate }),
    context: "",
  };
}

/** A detached snapshot holding exactly the supplied collections. */
function snapshot(records: {
  readonly clients?: readonly Client[];
  readonly engagements?: readonly Engagement[];
  readonly projects?: readonly Project[];
  readonly tasks?: readonly Task[];
}): Snapshot {
  return {
    clients: records.clients ?? [],
    engagements: records.engagements ?? [],
    projects: records.projects ?? [],
    tasks: records.tasks ?? [],
    items: [],
    meetings: [],
  };
}

/** Assert a lookup answered rather than the missing sentinel and return its value. */
function found<T>(result: T | typeof OPS_MISSING, what: string): T {
  assert.notEqual(result, OPS_MISSING, `${what} is returned`);
  return result as T;
}

/** The ids of the due groups in the order the operation returned them. */
function ids(details: readonly OpsTaskDetail[]): readonly string[] {
  return details.map((detail) => detail.id);
}

/** The shared projections module, parsed so its structure can be checked. */
function recordsSource(): ts.SourceFile {
  const url = new URL("../src/ops-records.ts", import.meta.url);
  return ts.createSourceFile(url.pathname, readFileSync(url, "utf8"), ts.ScriptTarget.Latest, true);
}

/** The single body of the named function in the shared projections module. */
function declarationBody(name: string): ts.Block {
  const bodies: ts.Block[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body !== undefined) {
      bodies.push(node.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(recordsSource());
  assert.equal(bodies.length, 1, `${name} is declared once in src/ops-records.ts`);
  return bodies[0];
}

/** The D1 hierarchy: North / Build / Launch. */
const D1 = {
  clients: [client("client-1", "North")],
  engagements: [engagement("engagement-1", "client-1", "Build")],
  projects: [project("project-1", "engagement-1", "Launch")],
  tasks: [task("task-1", "client-1", "engagement-1", { projectId: "project-1" })],
};

/** The D2 fixture: two clients with one engagement and project each. */
function dueFixture(): Snapshot {
  return snapshot({
    clients: [client("client-1", "North"), client("client-2", "South")],
    engagements: [engagement("engagement-1", "client-1", "Build"), engagement("engagement-2", "client-2", "Build")],
    projects: [project("project-1", "engagement-1", "Launch"), project("project-2", "engagement-2", "Launch")],
    tasks: [
      task("task-1", "client-1", "engagement-1", { projectId: "project-1", dueDate: "2026-12-20" }),
      task("task-2", "client-1", "engagement-1", { projectId: "project-1", dueDate: "2026-12-21" }),
      task("task-3", "client-1", "engagement-1", { projectId: "project-1", dueDate: "2026-12-28" }),
      task("task-4", "client-1", "engagement-1", { projectId: "project-1", owner: "Sam", dueDate: "2026-12-21" }),
      task("task-5", "client-2", "engagement-2", { projectId: "project-2", dueDate: "2026-12-21" }),
    ],
  });
}

/** The D3 fixture: two projects under engagement-1 and another engagement of client-1. */
function scopedFixture(): Snapshot {
  return snapshot({
    clients: [client("client-1", "North")],
    engagements: [engagement("engagement-1", "client-1", "Build"), engagement("engagement-2", "client-1", "Run")],
    projects: [project("project-1", "engagement-1", "Launch"), project("project-2", "engagement-1", "Grow")],
    tasks: [
      task("task-1", "client-1", "engagement-1", { projectId: "project-1", dueDate: "2026-12-21" }),
      task("task-2", "client-1", "engagement-1", { projectId: "project-2", dueDate: "2026-12-21" }),
      task("task-3", "client-1", "engagement-2", { dueDate: "2026-12-21" }),
    ],
  });
}

describe("operations: one shared hierarchy identity projection", () => {
  it("D1: clientIdentity projects only id and name, fresh on every call, with the stored spelling", () => {
    const input = { ...client("client-1", "North"), archived: false };
    const first = clientIdentity(input);
    const second = clientIdentity(input);
    assert.deepEqual(first, { id: "client-1", name: "North" });
    assert.deepEqual(Object.keys(first).sort(), ["id", "name"]);
    assert.notEqual(first, second, "each call builds a fresh object");
    assert.notEqual(first, input, "the identity is never the stored record");
    assert.deepEqual(clientIdentity({ id: " client-1", name: "  North & Co  " }), {
      id: " client-1",
      name: "  North & Co  ",
    }, "the stored spelling is copied exactly");
  });

  it("D1: clientIdentity delegates to the shared projector instead of rebuilding an identity", () => {
    const body = declarationBody("clientIdentity");
    assert.equal(body.statements.length, 1, "the projection is one delegation, not a local builder");
    const statement = body.statements[0];
    assert.ok(ts.isReturnStatement(statement), "the shared projector's result is returned");
    const returned = ts.isReturnStatement(statement) ? statement.expression : undefined;
    assert.ok(returned !== undefined, "the delegation returns a value");
    const expression = returned as ts.Expression;
    assert.ok(ts.isCallExpression(expression), "the identity comes from a call");
    const call = expression as ts.CallExpression;
    assert.equal(call.expression.getText(), "hierarchyIdentity", "the shared hierarchy projector builds the identity");
    assert.equal(call.arguments.length, 1, "the stored client is the only argument");
    assert.equal(call.arguments[0].getText(), "client", "the stored client is handed over unchanged");

    const literals: ts.ObjectLiteralExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) literals.push(node);
      ts.forEachChild(node, visit);
    };
    visit(body);
    assert.deepEqual(literals.length, 0, "no independent identity object is rebuilt inside clientIdentity");
  });

  it("D1: client, nested project and linked task scopes agree at all three levels", () => {
    const fixture = snapshot(D1);
    const clientResult = found(lookupClient(fixture, "client-1"), "the client lookup");
    assert.deepEqual(clientResult.client.scope, {
      client: { id: "client-1", name: "North" },
      engagement: null,
      project: null,
    });
    assert.equal(clientResult.client.scope.engagement, null, "a client has no engagement level");
    assert.equal(clientResult.client.scope.project, null, "a client has no project level");
    assert.equal(clientResult.client.background, "background of North", "the profile fields stay on the detail");
    assert.equal(clientResult.engagements.length, 1);
    assert.deepEqual(Object.keys(clientResult.client.scope.client ?? {}).sort(), ["id", "name"]);

    const projectResult: OpsProjectResult = found(lookupProject(fixture, "project-1"), "the project lookup");
    const expected = {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    };
    assert.deepEqual(projectResult.project.scope, expected);
    for (const level of ["client", "engagement", "project"] as const) {
      assert.deepEqual(Object.keys((projectResult.project.scope[level] as object)).sort(), ["id", "name"]);
    }
    assert.equal(projectResult.tasks.length, 1, "the linked task is returned");
    const linked = projectResult.tasks[0];
    assert.equal(linked.id, "task-1");
    assert.deepEqual(linked.scope, expected, "the task carries the same three stored identities");
    assert.notEqual(linked.scope.client, projectResult.project.scope.client, "each scope level is a fresh object");
    assert.notEqual(linked.scope, projectResult.project.scope, "each projection builds its own scope");

    const detail: OpsClientDetail = clientResult.client;
    assert.notEqual(detail.scope.client, detail.scope.engagement, "null levels are equal but not projected objects");
    const nested = clientResult.engagements[0];
    assert.deepEqual(nested.scope, {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    }, "an engagement stops at its own level");
  });

  it("D1: a projectless task keeps a null project level and its stored client and engagement identities", () => {
    const fixture = snapshot({
      clients: D1.clients,
      engagements: D1.engagements,
      projects: D1.projects,
      tasks: [task("task-8", "client-1", "engagement-1")],
    });
    const clientResult = found(lookupClient(fixture, "client-1"), "the client lookup");
    assert.deepEqual(clientResult.client.scope.client, { id: "client-1", name: "North" });
    const scope: OpsScope = clientResult.client.scope;
    assert.equal(scope.engagement, null);
    assert.equal(scope.project, null);
    assert.deepEqual(Object.keys(scope).sort(), ["client", "engagement", "project"]);
  });
});

describe("operations: list_open_tasks keeps the full owner, client, engagement and project matching", () => {
  it("D4: returns only Mira's task on client-1 and nothing for a single-space owner", () => {
    const fixture = snapshot({
      clients: [client("client-1", "North"), client("client-2", "South")],
      engagements: [engagement("engagement-1", "client-1", "Build"), engagement("engagement-2", "client-2", "Build")],
      tasks: [
        task("task-1", "client-1", "engagement-1", { owner: "Mira" }),
        task("task-2", "client-1", "engagement-1", { owner: "Sam" }),
        task("task-3", "client-2", "engagement-2", { owner: "Mira" }),
      ],
    });
    const matching = listOpenTasks(fixture, { owner: "Mira", clientId: "client-1" });
    assert.deepEqual(ids(matching.tasks), ["task-1"], "only Mira's task on client-1 qualifies");
    assert.deepEqual(matching.tasks[0].scope, {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: null,
    });

    assert.deepEqual(listOpenTasks(fixture, { owner: " ", clientId: "client-1" }).tasks, [], "a single space is an exact nonempty owner");
    assert.deepEqual(ids(listOpenTasks(fixture, { owner: "Mira", clientId: "client-2" }).tasks), ["task-3"], "the client filter still restricts");
  });
});

describe("operations: list_due_tasks delegates owner and client selection once", () => {
  it("D2: returns today and both ordered groups, and reads each delegated filter once", () => {
    const fixture = dueFixture();
    const today = "2026-12-21";
    const plain = listDueTasks(fixture, today, { owner: "Mira", clientId: "client-1" });
    assert.equal(plain.today, today);
    assert.deepEqual(ids(plain.overdue), ["task-1"]);
    assert.deepEqual(ids(plain.dueSoon), ["task-2", "task-3"]);
    assert.deepEqual(plain.overdue[0].scope, {
      client: { id: "client-1", name: "North" },
      engagement: { id: "engagement-1", name: "Build" },
      project: { id: "project-1", name: "Launch" },
    });

    const reads = { owner: 0, clientId: 0 };
    const instrumented: TaskQueryFilters = {
      get owner(): string {
        reads.owner += 1;
        return "Mira";
      },
      get clientId(): string {
        reads.clientId += 1;
        return "client-1";
      },
    };
    const counted = listDueTasks(fixture, today, instrumented);
    assert.deepEqual(counted, plain, "the instrumented call returns the same groups");
    assert.equal(reads.owner, 1, "the owner filter is read once for the whole selection");
    assert.equal(reads.clientId, 1, "the client filter is read once for the whole selection");

    const selector = selectDueTasks(fixture, today, { owner: "Mira", clientId: "client-1" });
    assert.deepEqual(ids(plain.overdue), selector.overdue.map((record) => record.id), "overdue membership matches selectDueTasks");
    assert.deepEqual(ids(plain.dueSoon), selector.dueSoon.map((record) => record.id), "dueSoon membership matches selectDueTasks");

    const unfiltered = listDueTasks(fixture, today, {});
    const empty = listDueTasks(fixture, today, { owner: "", clientId: "", engagementId: "", projectId: "" });
    assert.deepEqual(unfiltered, empty, "omitted and empty filters agree");
    const all = selectDueTasks(fixture, today, { owner: "", clientId: "" });
    assert.deepEqual(ids(unfiltered.overdue), all.overdue.map((record) => record.id));
    assert.deepEqual(ids(unfiltered.dueSoon), all.dueSoon.map((record) => record.id));
    assert.deepEqual(ids(unfiltered.dueSoon), ["task-2", "task-4", "task-5", "task-3"], "same-day ties keep ascending id order");
  });

  it("D3: narrows the selected groups by engagement and project alone and agrees with the selector", () => {
    const fixture = scopedFixture();
    const today = "2026-12-21";
    const scopesOf = (filters: TaskQueryFilters): readonly BoardScope[] => {
      const scopes: BoardScope[] = [];
      if (filters.engagementId !== undefined && filters.engagementId !== "") {
        scopes.push({ kind: "engagement", id: filters.engagementId });
      }
      if (filters.projectId !== undefined && filters.projectId !== "") {
        scopes.push({ kind: "project", id: filters.projectId });
      }
      return scopes;
    };
    const expected = (filters: TaskQueryFilters): { overdue: readonly string[]; dueSoon: readonly string[] } => {
      const selected = selectDueTasks(fixture, today, { owner: "Mira", clientId: "client-1" });
      const scopes = scopesOf(filters);
      const keep = (record: Task): boolean => scopes.every((scope) => taskInScope(record, scope));
      return {
        overdue: selected.overdue.filter(keep).map((record) => record.id),
        dueSoon: selected.dueSoon.filter(keep).map((record) => record.id),
      };
    };

    const narrow = { owner: "Mira", clientId: "client-1", engagementId: "engagement-1", projectId: "project-2" };
    const narrowed = listDueTasks(fixture, today, narrow);
    assert.deepEqual(narrowed.overdue, []);
    assert.deepEqual(ids(narrowed.dueSoon), ["task-2"], "only the project of task-2 survives both scope levels");
    assert.deepEqual(expected(narrow), { overdue: [], dueSoon: ["task-2"] });

    const switched = { ...narrow, engagementId: "engagement-2" };
    const mismatch = listDueTasks(fixture, today, switched);
    assert.deepEqual(mismatch.overdue, []);
    assert.deepEqual(mismatch.dueSoon, []);
    assert.deepEqual(expected(switched), { overdue: [], dueSoon: [] });

    for (const filters of [narrow, switched, { owner: "Mira", clientId: "client-1" }, { owner: "Mira", clientId: "client-1", engagementId: "engagement-2" }]) {
      const result = listDueTasks(fixture, today, filters);
      const wanted = expected(filters);
      assert.deepEqual(ids(result.overdue), wanted.overdue, `overdue agrees with the selector for ${JSON.stringify(filters)}`);
      assert.deepEqual(ids(result.dueSoon), wanted.dueSoon, `dueSoon agrees with the selector for ${JSON.stringify(filters)}`);
    }
  });

  it("D3: never passes the caller's filter object back through owner or client matching", () => {
    const fixture = scopedFixture();
    const reads = { owner: 0, clientId: 0, engagementId: 0, projectId: 0 };
    const instrumented: TaskQueryFilters = {
      get owner(): string {
        reads.owner += 1;
        return "Mira";
      },
      get clientId(): string {
        reads.clientId += 1;
        return "client-1";
      },
      get engagementId(): string {
        reads.engagementId += 1;
        return "engagement-1";
      },
      get projectId(): string {
        reads.projectId += 1;
        return "project-2";
      },
    };
    const result = listDueTasks(fixture, "2026-12-21", instrumented);
    assert.deepEqual(ids(result.dueSoon), ["task-2"]);
    assert.equal(reads.owner, 1, "owner is read once, by selection alone");
    assert.equal(reads.clientId, 1, "clientId is read once, by selection alone");
    assert.equal(reads.engagementId, 1, "the engagement id is read once");
    assert.equal(reads.projectId, 1, "the project id is read once");
  });
});
