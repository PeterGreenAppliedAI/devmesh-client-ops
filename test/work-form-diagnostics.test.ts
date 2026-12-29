/**
 * The task, work-item and meeting record forms use the structured diagnostic of
 * a refusal to choose the control it names. A record-field refusal belongs to
 * its exact field identity, an unknown project selection to the visible
 * project select, and identity or parent conflicts stay summary-only. Wording
 * is never searched for a field.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FormError,
  recordFormFieldErrors,
  renderFormError,
} from "../src/html.ts";
import {
  ITEM_KINDS,
  ITEM_STATES,
  MissingRecordError,
  TASK_PRIORITIES,
  TASK_STATUSES,
  ValidationError,
} from "../src/model.ts";
import { readForm } from "./form-page.ts";

describe("work forms: structured diagnostics", () => {
  const fields = [
    { name: "title", label: "Title", required: true },
    { name: "status", label: "Status", type: "select" as const },
    { name: "projectId", label: "Project", type: "select" as const, optional: true },
  ];

  it("associates a record-field refusal by its exact field identity", () => {
    const required = new ValidationError("task.title must be nonblank", {
      kind: "record_field",
      family: "task",
      field: "title",
      reason: "required",
    });
    assert.deepEqual(recordFormFieldErrors(required, "task", { title: "" }, fields), [
      { field: "title", message: "task.title must be nonblank", value: "" },
    ]);
    assert.deepEqual(recordFormFieldErrors(required, "work item", { title: "" }, fields), []);
    const missing = new MissingRecordError('No project with id "project-99"', undefined, {
      kind: "missing_record",
      family: "project",
      id: "project-99",
    });
    assert.deepEqual(
      recordFormFieldErrors(missing, "task", { projectId: "project-99" }, fields, "project-99"),
      [{ field: "projectId", message: 'No project with id "project-99"', value: "project-99" }],
    );
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "project-2" }, fields, "project-2"), []);
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "" }, fields, ""), []);
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "project-99" }, fields, undefined), []);
    const other = new MissingRecordError('No engagement with id "project-99"', undefined, {
      kind: "missing_record",
      family: "engagement",
      id: "project-99",
    });
    assert.deepEqual(recordFormFieldErrors(other, "task", { projectId: "project-99" }, fields, "project-99"), []);
    const conflict = new ValidationError('projectId "p" does not belong to engagementId "e"', {
      kind: "placement",
      reason: "conflicting_parents",
      selector: "projectId",
    });
    assert.deepEqual(recordFormFieldErrors(conflict, "task", { projectId: "p" }, fields, "p"), []);
    assert.deepEqual(
      recordFormFieldErrors(
        missing,
        "task",
        { projectId: "project-99" },
        [{ name: "projectId", label: "Project", hidden: true, value: "project-1" }],
        "project-99",
      ),
      [],
    );
    assert.deepEqual(recordFormFieldErrors(new ValidationError("unrelated"), "task", { projectId: "p" }, fields, "p"), []);
  });

  it("renders matching and mismatched choice vocabularies, explicit text and an independent error", () => {
    const selectFields = [
      {
        name: "status",
        label: "Status",
        type: "select" as const,
        options: TASK_STATUSES.map((status) => ({ value: status, label: status })),
      },
      { name: "title", label: "Title", required: true },
    ];
    const render = (error: FormError) => readForm(renderFormError(error.withPresentation({ submitLabel: "Save task" })));
    const matching = render(
      new FormError(
        "Please revise.",
        { status: "paused" },
        [{ field: "status", message: "Please revise." }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "invalid_choice", allowed: [...TASK_STATUSES] },
      ),
    );
    assert.deepEqual(matching.alertItems, ["Choose a valid status"]);
    assert.deepEqual(matching.control("status")?.messages, ["Choose a valid status"]);

    const mismatched = render(
      new FormError(
        "Please revise.",
        { status: "paused" },
        [{ field: "status", message: "Please revise." }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "invalid_choice", allowed: ["open", "done"] },
      ),
    );
    assert.deepEqual(mismatched.alertItems, ["Please revise."]);
    assert.doesNotMatch(mismatched.alertItems.join(" "), /Choose a valid/);

    const explicit = render(
      new FormError(
        "raw",
        { status: "paused" },
        [{ field: "status", message: "raw", display: "Shown as given" }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "required" },
      ),
    );
    assert.deepEqual(explicit.control("status")?.messages, ["Shown as given"]);

    const independent = render(
      new FormError(
        "Title is required",
        { title: "" },
        [{ field: "title", message: "task.title must be nonblank" }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "required" },
      ),
    );
    assert.deepEqual(independent.control("title")?.messages, ["Title is required"]);
  });
});

// ---------------------------------------------------------------------------
// Real HTTP submissions through the task, work-item and meeting routes
// ---------------------------------------------------------------------------

import { request as httpRequest } from "node:http";
import { after } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { Page } from "./page-reader.ts";
import { openReviewWorkspace, seedClientOnly, type ReviewWorkspace } from "./fixtures/time-billing-review.ts";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  path: string,
  form?: Record<string, string>,
): Promise<Reply> {
  const url = new URL(base);
  const method = form === undefined ? "GET" : "POST";
  const body = form === undefined ? "" : new URLSearchParams(form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path, headers, agent: false },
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

function redirectTarget(reply: Reply): string {
  const location = reply.headers["location"];
  assert.ok(typeof location === "string", "the reply redirects");
  return location;
}

/** A real store whose caught work-record errors get their message rewritten. */
function patchedStore(store: Store, methods: readonly string[], rewrite: (error: Error) => Error): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === "string" && methods.includes(prop) && typeof value === "function") {
        return async (...args: unknown[]): Promise<unknown> => {
          try {
            return await (value as (...inner: unknown[]) => Promise<unknown>).apply(target, args);
          } catch (error) {
            throw error instanceof Error ? rewrite(error) : error;
          }
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const servers: StartedServer[] = [];
const workspaces: ReviewWorkspace[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const ws of workspaces) await ws.close();
});

async function serve(store: Store): Promise<string> {
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return server.origin;
}

const REWRITTEN = "Please revise.";

describe("work forms: real HTTP submissions", () => {
  it("D1: a rewritten invalid date keeps its own editable text and instruction", async () => {
    const ws = await openReviewWorkspace("work-form-diagnostics-d1-");
    workspaces.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    await ws.store.createProject({ engagementId: "engagement-1", name: "Launch" });
    await ws.store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Planning",
    });
    const store = patchedStore(ws.store, ["updateTask"], (error) =>
      new ValidationError(REWRITTEN, error instanceof ValidationError ? error.diagnostic : undefined),
    );
    const origin = await serve(store);

    const reply = await send(origin, "/tasks/task-1/edit", {
      id: "task-1",
      title: "Planning",
      dueDate: "2026-02-30",
    });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    const dueDate = form.visible("dueDate");
    assert.ok(dueDate !== undefined);
    assert.equal(dueDate.invalid, true);
    assert.equal(dueDate.value, "2026-02-30");
    assert.deepEqual(dueDate.inlineErrors, ["Enter a valid date for due date"]);
    assert.deepEqual(form.alertItems, ["Enter a valid date for due date"]);
    assert.equal(form.visible("title")?.invalid, false);
    assert.equal(ws.store.snapshot().tasks.find((t) => t.id === "task-1")?.dueDate, undefined);

    // A corrected retry from the correction's own values saves the change.
    const corrected = {
      ...form.values,
      dueDate: "2026-02-28",
    };
    const retried = await send(origin, form.action, corrected);
    assert.match(redirectTarget(retried), /^\/tasks\/task-1$/);
    assert.equal(ws.store.snapshot().tasks.find((t) => t.id === "task-1")?.dueDate, "2026-02-28");
  });

  it("D2: a missing project on an edit marks only the project select and keeps the title", async () => {
    const ws = await openReviewWorkspace("work-form-diagnostics-d2-");
    workspaces.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    await ws.store.createProject({ engagementId: "engagement-1", name: "Launch" });
    await ws.store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Planning",
    });
    const store = patchedStore(ws.store, ["updateTask"], (error) =>
      new MissingRecordError("Selection unavailable.", undefined, error instanceof MissingRecordError ? error.diagnostic : undefined),
    );
    const origin = await serve(store);

    const reply = await send(origin, "/tasks/task-1/edit", {
      id: "task-1",
      title: "project-99",
      projectId: "project-99",
    });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.deepEqual(form.inlineErrorFields, ["projectId"]);
    assert.deepEqual(form.visible("projectId")?.inlineErrors, ["Selection unavailable."]);
    assert.deepEqual(form.alertItems, ["Selection unavailable."]);
    assert.equal(form.visible("title")?.invalid, false);
    assert.equal(form.visible("title")?.value, "project-99");
    assert.equal(form.visible("projectId")?.value, "project-99");
    assert.ok(form.visible("projectId")?.choices.some((c) => c.value === "project-99" && c.selected));
    const before = JSON.stringify(ws.store.snapshot());
    assert.equal(ws.store.snapshot().tasks.find((t) => t.id === "task-1")?.title, "Planning");
    assert.ok(before.includes("Planning"));
    // Raw HTML escaping of the rejected option and the quoted title.
    assert.match(reply.body, /value="project-99"/);
  });

  it("D3: a cross-engagement project is summary-only and changes nothing", async () => {
    const ws = await openReviewWorkspace("work-form-diagnostics-d3-");
    workspaces.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    const other = await ws.store.createEngagement({ clientId: "client-1", name: "Support", status: "active" });
    await ws.store.createProject({ engagementId: "engagement-1", name: "Launch" });
    await ws.store.createProject({ engagementId: other.id, name: "Foreign" });
    const item = await ws.store.createItem({
      clientId: "client-1",
      engagementId: "engagement-1",
      kind: "decision",
      title: "Choose",
      state: "open",
    });
    const origin = await serve(ws.store);
    const before = JSON.stringify(ws.store.snapshot());
    const reply = await send(origin, `/items/${item.id}/edit`, {
      id: item.id,
      projectId: "project-2",
    });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.deepEqual(form.inlineErrorFields, []);
    assert.equal(form.visible("projectId")?.invalid, false);
    assert.deepEqual(form.alertItems, []);
    assert.match(form.alert, /Project "project-2" does not belong to Engagement "engagement-1"/);
    assert.equal(form.visible("projectId")?.value, "project-2");
    assert.equal(JSON.stringify(ws.store.snapshot()), before);
    assert.equal(ws.store.snapshot().items.find((i) => i.id === item.id)?.projectId, undefined);
  });

  it("D4: a conflicting parent on a meeting edit keeps the hidden parent and the notes", async () => {
    const ws = await openReviewWorkspace("work-form-diagnostics-d4-");
    workspaces.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    await ws.store.createMeeting({
      clientId: "client-1",
      engagementId: "engagement-1",
      title: "Kickoff",
      date: "2026-03-03",
      notes: "old",
    });
    const origin = await serve(ws.store);
    const before = JSON.stringify(ws.store.snapshot());
    const reply = await send(origin, "/meetings/meeting-1/edit", {
      id: "meeting-1",
      engagementId: "notes",
      title: "",
      notes: "Planning",
    });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.equal(form.action, "/meetings/meeting-1/edit");
    assert.equal(form.visible("title")?.value, "");
    assert.equal(form.visible("notes")?.value, "Planning");
    assert.equal(form.control("engagementId")?.value, "engagement-1");
    assert.deepEqual(form.inlineErrorFields, []);
    assert.equal(form.alertItems.length, 0);
    assert.match(form.alert, /Submitted Engagement "notes" is not the parent engagement of this form/);
    assert.equal(JSON.stringify(ws.store.snapshot()), before);
  });
});

describe("work forms: translated enum and required refusals", () => {
  it("chooses a control by its diagnostic when the stored wording is rewritten", async () => {
    const ws = await openReviewWorkspace("work-form-diagnostics-table-");
    workspaces.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    await ws.store.createProject({ engagementId: "engagement-1", name: "Launch" });
    const task = await ws.store.createTask({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      title: "Plan",
      status: "open",
      priority: "normal",
    });
    const item = await ws.store.createItem({
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      kind: "decision",
      title: "Choose",
      state: "open",
    });
    const store = patchedStore(ws.store, ["updateTask", "updateItem"], (error) =>
      error instanceof ValidationError
        ? new ValidationError(REWRITTEN, error.diagnostic)
        : error,
    );
    const origin = await serve(store);

    const cases: readonly {
      readonly path: string;
      readonly form: Record<string, string>;
      readonly field: string;
      readonly cards: readonly string[];
      readonly instruction: string;
      readonly offered: readonly string[];
    }[] = [
      {
        path: `/tasks/${task.id}/edit`,
        form: { id: task.id, title: "", status: "open", priority: "normal" },
        field: "title",
        cards: ["task.title must be nonblank"],
        instruction: "Title is required",
        offered: [],
      },
      {
        path: `/tasks/${task.id}/edit`,
        form: { id: task.id, title: "Plan", status: "paused", priority: "normal" },
        field: "status",
        cards: [TASK_STATUSES.join(", ")],
        instruction: "Choose a valid status",
        offered: [...TASK_STATUSES],
      },
      {
        path: `/tasks/${task.id}/edit`,
        form: { id: task.id, title: "Plan", status: "open", priority: "urgent" },
        field: "priority",
        cards: [TASK_PRIORITIES.join(", ")],
        instruction: "Choose a valid priority",
        offered: [...TASK_PRIORITIES],
      },
      {
        path: `/items/${item.id}/edit`,
        form: { id: item.id, title: "Choose", kind: "odd", state: "open" },
        field: "kind",
        cards: [ITEM_KINDS.join(", ")],
        instruction: "Choose a valid kind",
        offered: [...ITEM_KINDS],
      },
      {
        path: `/items/${item.id}/edit`,
        form: { id: item.id, title: "Choose", kind: "decision", state: "paused" },
        field: "state",
        cards: [ITEM_STATES.join(", ")],
        instruction: "Choose a valid state",
        offered: [...ITEM_STATES],
      },
    ];

    for (const entry of cases) {
      const reply = await send(origin, entry.path, entry.form);
      assert.equal(reply.status, 400, entry.field);
      const form = readForm(new Page(reply.body));
      const control = form.visible(entry.field);
      assert.ok(control !== undefined, entry.field);
      assert.equal(control.invalid, true, entry.field);
      assert.deepEqual(control.inlineErrors, [entry.instruction], entry.field);
      assert.deepEqual(form.inlineErrorFields, [entry.field], entry.field);
      assert.ok(form.alertItems.includes(entry.instruction), entry.field);
      // The offered choices keep the model's ordered vocabulary, with the
      // rejected value shown selected for correction at the end.
      const choices = control.choices.map((choice) => choice.value);
      assert.deepEqual(choices.slice(0, entry.offered.length), entry.offered, entry.field);
      if (entry.offered.length > 0) {
        const rejected = control.choices[choices.length - 1];
        assert.equal(rejected.selected, true, entry.field);
      }
    }
  });
});
