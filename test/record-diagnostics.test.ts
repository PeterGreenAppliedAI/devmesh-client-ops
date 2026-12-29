/**
 * Structured validation diagnostics from the record parsers into the hierarchy
 * and board corrections: the constructors keep their old shapes, the readable
 * messages are unchanged, and a structured refusal reaches the alert and its
 * own control even when the raw message says nothing about the field.
 */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { after, describe, it } from "node:test";
import { FormError, renderForm } from "../src/html.ts";
import {
  ENGAGEMENT_STATUSES,
  ITEM_KINDS,
  ITEM_STATES,
  MissingRecordError,
  ROUNDING_RULES,
  TASK_STATUSES,
  ValidationError,
  parseClient,
  parseEngagement,
  parseMeeting,
  parseProject,
  parseTask,
  parseWorkItem,
  requireDate,
  requireRateCents,
  requireRoundingRule,
} from "../src/model.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { readForm } from "./form-page.ts";
import { Page } from "./page-reader.ts";
import { openReviewWorkspace, seedClientOnly, type ReviewWorkspace } from "./fixtures/time-billing-review.ts";

// ---------------------------------------------------------------------------
// Constructors and the model's diagnostics
// ---------------------------------------------------------------------------

describe("validation diagnostics on the error classes", () => {
  it("keeps the old and new constructor calls, messages and class identities", () => {
    const plain = new ValidationError("client.name must be nonblank");
    assert.equal(plain.message, "client.name must be nonblank");
    assert.equal(plain.name, "ValidationError");
    assert.equal(plain instanceof Error, true);
    assert.equal(plain.diagnostic, undefined);

    const tagged = new ValidationError("client.name must be nonblank", {
      kind: "record_field",
      family: "client",
      field: "name",
      reason: "required",
    });
    assert.equal(tagged.message, "client.name must be nonblank");
    assert.equal(tagged instanceof ValidationError, true);
    assert.deepEqual(tagged.diagnostic, {
      kind: "record_field",
      family: "client",
      field: "name",
      reason: "required",
    });
  });

  it("keeps MissingRecordError's record argument and adds the missing-record diagnostic", () => {
    const old = new MissingRecordError("No time entry with id \"time-9\"", { kind: "time entry", id: "time-9" });
    assert.deepEqual(old.record, { kind: "time entry", id: "time-9" });
    assert.equal(old.diagnostic, undefined);
    assert.equal(old.name, "MissingRecordError");

    const id = "client-\"odd\" id\n1";
    const tagged = new MissingRecordError("No client with id " + JSON.stringify(id), undefined, {
      kind: "missing_record",
      family: "client",
      id,
    });
    assert.deepEqual(tagged.diagnostic, { kind: "missing_record", family: "client", id });
    assert.equal(tagged.record, undefined);
    assert.equal(tagged instanceof Error, true);
  });
});

// ---------------------------------------------------------------------------
// The six record parsers
// ---------------------------------------------------------------------------

describe("record parsers carry family, exact field and reason", () => {
  const client = {
    id: "client-1",
    name: "North",
    background: "",
    contacts: "",
    stakeholders: "",
    requirements: "",
    objectives: "",
  };
  const engagement = {
    id: "engagement-1",
    clientId: "client-1",
    name: "Build",
    objectives: "",
    status: "active",
  };
  const project = {
    id: "project-1",
    engagementId: "engagement-1",
    name: "Launch",
    objectives: "",
    status: "planned",
  };
  const task = {
    id: "task-1",
    clientId: "client-1",
    engagementId: "engagement-1",
    title: "Plan",
    status: "open",
    priority: "normal",
    owner: "",
    context: "",
  };
  const item = {
    id: "item-1",
    clientId: "client-1",
    engagementId: "engagement-1",
    kind: "decision",
    title: "Choose",
    context: "",
    state: "open",
  };
  const meeting = {
    id: "meeting-1",
    clientId: "client-1",
    engagementId: "engagement-1",
    title: "Kickoff",
    date: "2026-12-14",
    notes: "",
  };
  const families = [
    ["client", parseClient, client, "weird.thing"],
    ["engagement", parseEngagement, engagement, "a record"],
    ["project", parseProject, project, "thing"],
    ["task", parseTask, task, "a task"],
    ["work item", parseWorkItem, item, "item"],
    ["meeting", parseMeeting, meeting, "calendar entry"],
  ] as const;

  it("tags blank required text as required and keeps the raw message, whatever the what is", () => {
    for (const [family, parse, base, what] of families) {
      const field = "title" in base ? "title" : "name";
      const input = { ...base, [field]: "   " };
      assert.throws(
        () => (parse as (value: unknown, what?: string) => unknown)(input, what),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, `${what}.${field} must be nonblank`);
          assert.deepEqual(error.diagnostic, {
            kind: "record_field",
            family,
            field,
            reason: "required",
          });
          return true;
        },
        `${family} names its blank field`,
      );
    }
  });

  it("tags a wrong field type as invalid_field and reports the first failure in order", () => {
    assert.throws(
      () => parseClient({ ...client, name: 4, background: 7 }, "c"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "c.name must be a string");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "client",
          field: "name",
          reason: "invalid_field",
        });
        return true;
      },
    );
    assert.throws(
      () => parseTask({ ...task, id: 1, title: "" }, "t"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "t.id must be a string");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "task",
          field: "id",
          reason: "invalid_field",
        });
        return true;
      },
    );
    assert.throws(
      () => parseMeeting({ ...meeting, title: 9 }, "m"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "meeting",
          field: "title",
          reason: "invalid_field",
        });
        return true;
      },
    );
  });

  it("carries the ordered vocabulary for every enum field and its original message", () => {
    const cases = [
      [
        "engagement status",
        () => parseEngagement({ ...engagement, status: "paused" }, "eng"),
        "eng.status must be one of " + ENGAGEMENT_STATUSES.join(", "),
        "engagement",
        "status",
        ENGAGEMENT_STATUSES,
      ],
      [
        "project status",
        () => parseProject({ ...project, status: "paused" }, "proj"),
        "proj.status must be one of " + ENGAGEMENT_STATUSES.join(", "),
        "project",
        "status",
        ENGAGEMENT_STATUSES,
      ],
      [
        "task status",
        () => parseTask({ ...task, status: "paused" }, "tsk"),
        "tsk.status must be one of " + TASK_STATUSES.join(", "),
        "task",
        "status",
        TASK_STATUSES,
      ],
      [
        "task priority",
        () => parseTask({ ...task, priority: "urgent" }, "tsk"),
        "tsk.priority must be one of " + ["low", "normal", "high"].join(", "),
        "task",
        "priority",
        ["low", "normal", "high"],
      ],
      [
        "item kind",
        () => parseWorkItem({ ...item, kind: "nope" }, "wi"),
        "wi.kind must be one of " + ITEM_KINDS.join(", "),
        "work item",
        "kind",
        ITEM_KINDS,
      ],
      [
        "item state",
        () => parseWorkItem({ ...item, state: "archived" }, "wi"),
        "wi.state must be one of " + ITEM_STATES.join(", "),
        "work item",
        "state",
        ITEM_STATES,
      ],
      [
        "engagement rounding rule",
        () => parseEngagement({ ...engagement, roundingRule: "hourly" }, "eng"),
        "rule must be one of " + ROUNDING_RULES.join(", "),
        "engagement",
        "roundingRule",
        ROUNDING_RULES,
      ],
    ] as const;
    for (const [, run, message, family, field, allowed] of cases) {
      assert.throws(run, (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, message);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family,
          field,
          reason: "invalid_choice",
          allowed: [...allowed],
        });
        return true;
      });
    }
    // The default rounding rule and a valid record keep their output.
    assert.equal(parseEngagement(engagement).roundingRule, "quarter_hour");
    assert.equal(requireRoundingRule("half_hour"), "half_hour");
    assert.equal(parseProject(project).name, "Launch");
  });

  it("tags project links and dates from the task, item and meeting parsers", () => {
    assert.throws(
      () => parseTask({ ...task, projectId: "  " }, "tsk"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "tsk.projectId must be a nonblank project id when supplied");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "task",
          field: "projectId",
          reason: "invalid_project_id",
        });
        return true;
      },
    );
    assert.throws(
      () => parseWorkItem({ ...item, projectId: 5 }, "wi"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "work item",
          field: "projectId",
          reason: "invalid_project_id",
        });
        return true;
      },
    );
    assert.throws(
      () => parseMeeting({ ...meeting, date: "2026-02-30" }, "m"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "m.date must be a real calendar date");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "meeting",
          field: "date",
          reason: "invalid_date",
        });
        return true;
      },
    );
    assert.throws(
      () => parseTask({ ...task, dueDate: "tomorrow" }, "tsk"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "tsk.dueDate must be a YYYY-MM-DD date");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "task",
          field: "dueDate",
          reason: "invalid_date",
        });
        return true;
      },
    );
    assert.equal(parseTask({ ...task, dueDate: "" }).dueDate, undefined);
    assert.equal(parseMeeting(meeting).date, "2026-12-14");
    assert.equal(requireDate("2026-12-14", "date"), "2026-12-14");
    assert.throws(
      () => requireDate("nope", "date"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.diagnostic, undefined);
        return true;
      },
    );
  });

  it("tags rate failures on both record families and keeps standalone rate reasons", () => {
    assert.throws(
      () => parseClient({ ...client, hourlyRate: -5 }, "c"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "c.hourlyRate must not be negative");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "client",
          field: "hourlyRate",
          reason: "negative_rate",
        });
        return true;
      },
    );
    assert.throws(
      () => parseEngagement({ ...engagement, hourlyRate: 1.005 }, "eng"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "eng.hourlyRate must have at most two decimal places");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "engagement",
          field: "hourlyRate",
          reason: "invalid_rate_precision",
        });
        return true;
      },
    );
    assert.throws(
      () => parseEngagement({ ...engagement, hourlyRate: null }, "eng"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "eng.hourlyRate must be a finite number when supplied");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "engagement",
          field: "hourlyRate",
          reason: "invalid_field",
        });
        return true;
      },
    );
    assert.throws(
      () => parseClient({ ...client, hourlyRate: Number.POSITIVE_INFINITY }, "c"),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "client",
          field: "hourlyRate",
          reason: "invalid_field",
        });
        return true;
      },
    );
    assert.equal(requireRateCents(0.29), 29n);
    assert.equal(parseClient({ ...client, hourlyRate: 75.5 }).hourlyRate, 75.5);
    assert.equal(parseEngagement({ ...engagement, hourlyRate: 100 }).hourlyRate, 100);
    for (const [rate, message] of [
      [-1, "rate must not be negative"],
      [1.005, "rate must have at most two decimal places"],
      [Number.NaN, "rate must be a finite number or null"],
    ] as const) {
      assert.throws(() => requireRateCents(rate), (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, message);
        assert.equal(error.diagnostic, undefined);
        return true;
      });
    }
  });
});

// ---------------------------------------------------------------------------
// The structured conversion in html.ts
// ---------------------------------------------------------------------------

describe("structured field conversion", () => {
  const fields = [
    { name: "name", label: "Name", required: true },
    { name: "status", label: "Status", type: "select" as const, options: [{ value: "open", label: "Open" }, { value: "done", label: "Done" }] },
    { name: "id", label: "Id", hidden: true, value: "x" },
  ];

  it("resolves the exact visible control, reuses submitted values and skips absent ones", async () => {
    const { fieldErrorsForDiagnostic } = await import("../src/html.ts");
    const diagnostic = {
      kind: "record_field" as const,
      family: "client" as const,
      field: "name",
      reason: "required" as const,
    };
    assert.deepEqual(
      fieldErrorsForDiagnostic(diagnostic, "whatever", { name: "   " }, fields),
      [{ field: "name", message: "whatever", value: "   " }],
    );
    assert.deepEqual(fieldErrorsForDiagnostic(diagnostic, "whatever", {}, fields), [
      { field: "name", message: "whatever" },
    ]);
    assert.deepEqual(
      fieldErrorsForDiagnostic({ ...diagnostic, field: "id" }, "m", {}, fields),
      [],
    );
    assert.deepEqual(fieldErrorsForDiagnostic({ ...diagnostic, field: "other" }, "m", {}, fields), []);
    assert.deepEqual(
      fieldErrorsForDiagnostic({ kind: "missing_record", family: "client", id: "c" }, "m", {}, fields),
      [],
    );
    assert.deepEqual(fieldErrorsForDiagnostic(undefined, "m", {}, fields), []);
  });

  it("keeps the diagnostic on FormError through presentation and notice", () => {
    const diagnostic = {
      kind: "record_field" as const,
      family: "engagement" as const,
      field: "status",
      reason: "invalid_choice" as const,
      allowed: ["open", "done"],
    };
    const error = new FormError("raw", { status: "paused" }, [], fields, "/x", diagnostic)
      .withNotice("<p>n</p>")
      .withPresentation({ submitLabel: "Save" });
    assert.deepEqual(error.diagnostic, diagnostic);
    assert.equal(error.message, "raw");
    const html = renderForm({
      action: error.action,
      fields: error.fields,
      values: error.values,
      errors: error.fieldErrors,
      summary: error.message,
    });
    assert.equal(typeof html, "string");
  });
});

// ---------------------------------------------------------------------------
// Real HTTP submissions through the hierarchy and board routes
// ---------------------------------------------------------------------------

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** A real store whose caught updateClient/updateEngagement errors get their message rewritten. */
function patchedStore(
  store: Store,
  rewrite: (error: Error) => Error,
  alwaysThrow = false,
): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if ((prop === "updateClient" || prop === "updateEngagement") && typeof value === "function") {
        return async (...args: unknown[]): Promise<unknown> => {
          if (alwaysThrow) throw rewrite(new Error("unused"));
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

function send(base: string, path: string, form?: Record<string, string>): Promise<Reply> {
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

const opened: ReviewWorkspace[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const ws of opened) await ws.close();
});

async function serve(store: Store): Promise<string> {
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return server.origin;
}

const REWRITTEN = "Please revise.";

describe("real submissions use the structured diagnostic", () => {
  it("D1: a blank client name keeps 'Name is required' once and keeps the spaces", async () => {
    const ws = await openReviewWorkspace("record-diagnostics-d1-");
    opened.push(ws);
    await seedClientOnly(ws.store);
    const store = patchedStore(ws.store, (error) => new ValidationError(REWRITTEN, error instanceof ValidationError ? error.diagnostic : undefined));
    const origin = await serve(store);

    const reply = await send(origin, "/clients/client-1/edit", { id: "client-1", name: "   " });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.deepEqual(form.alertItems, ["Name is required"]);
    assert.equal(form.alert, "Name is required");
    const name = form.visible("name");
    assert.ok(name !== undefined);
    assert.equal(name.invalid, true);
    assert.deepEqual(name.inlineErrors, ["Name is required"]);
    assert.deepEqual(name.messages, ["Name is required"]);
    assert.equal(name.value, "   ");
    assert.equal(ws.store.snapshot().clients.find((c) => c.id === "client-1")?.name, "North");
  });

  it("D2: an off-list engagement status is a choice correction that keeps the rejected value", async () => {
    const ws = await openReviewWorkspace("record-diagnostics-d2-");
    opened.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    const store = patchedStore(ws.store, (error) => new ValidationError(REWRITTEN, error instanceof ValidationError ? error.diagnostic : undefined));
    const origin = await serve(store);

    const reply = await send(origin, "/engagements/engagement-1/edit", { id: "engagement-1", status: "paused" });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    const status = form.visible("status");
    assert.ok(status !== undefined);
    assert.equal(status.invalid, true);
    assert.deepEqual(status.inlineErrors, ["Choose a valid status"]);
    assert.equal(status.value, "paused");
    assert.ok(form.alertItems.includes("Choose a valid status"));
    assert.equal(ws.store.snapshot().engagements.find((e) => e.id === "engagement-1")?.status, "active");
  });

  it("D3: an off-list move status is corrected in place and retries to waiting", async () => {
    const ws = await openReviewWorkspace("record-diagnostics-d3-");
    opened.push(ws);
    await seedClientOnly(ws.store);
    await ws.store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
    await ws.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Plan", status: "open" });
    const origin = await serve(ws.store);

    const reply = await send(origin, "/tasks/task-1/move", {
      scopeKind: "client",
      scopeId: "client-1",
      id: "task-1",
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "",
      status: "paused",
    });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.equal(form.submitLabel, "Move");
    const status = form.visible("status");
    assert.ok(status !== undefined);
    assert.equal(status.invalid, true);
    assert.deepEqual(status.inlineErrors, ["Choose a valid status"]);
    assert.equal(form.value("scopeKind"), "client");
    assert.equal(form.value("scopeId"), "client-1");

    const retry = await send(origin, form.action, { ...form.values, status: "waiting" });
    assert.equal(retry.status, 303);
    assert.equal(retry.headers.location, "/clients/client-1/kanban");
    assert.equal(ws.store.snapshot().tasks.find((t) => t.id === "task-1")?.status, "waiting");

    // The route itself returns a FormError whose diagnostic names the task
    // status and its ordered vocabulary, not just a rendered message.
    const { kanbanRoutes } = await import("../src/kanban-pages.ts");
    const routes = kanbanRoutes(ws.store);
    await ws.store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Next", status: "open" });
    await assert.rejects(
      async () => {
        await routes.move.post!.render({
          method: "POST",
          path: "/tasks/task-2/move",
          form: {
            scopeKind: "client",
            scopeId: "client-1",
            id: "task-2",
            clientId: "client-1",
            engagementId: "engagement-1",
            projectId: "",
            status: "paused",
          },
        });
      },
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.message, `task.status must be one of ${TASK_STATUSES.join(", ")}`);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "task",
          field: "status",
          reason: "invalid_choice",
          allowed: [...TASK_STATUSES],
        });
        return true;
      },
    );
  });

  it("D4: an unclassified refusal stays summary-only and keeps the submitted value", async () => {
    const ws = await openReviewWorkspace("record-diagnostics-d4-");
    opened.push(ws);
    await seedClientOnly(ws.store);
    const store = patchedStore(ws.store, () => new ValidationError("client.name must be nonblank"), true);
    const origin = await serve(store);

    const reply = await send(origin, "/clients/client-1/edit", { id: "client-1", name: "North" });
    assert.equal(reply.status, 400);
    const form = readForm(new Page(reply.body));
    assert.equal(form.visible("name")?.value, "North");
    assert.equal(form.visible("name")?.invalid, false);
    assert.deepEqual(form.inlineErrorFields, []);
    assert.equal(form.controls.filter((c) => !c.hidden && c.invalid).length, 0);
    assert.ok(form.alert.includes("Name must be nonblank"));
    assert.deepEqual(form.alertItems, []);
  });

  it("tags a known missing hierarchy record and leaves a malformed path untagged", async () => {
    const ws = await openReviewWorkspace("record-diagnostics-missing-");
    opened.push(ws);
    await seedClientOnly(ws.store);
    const origin = await serve(ws.store);

    const missing = await send(origin, "/clients/client-99/edit");
    assert.equal(missing.status, 404);
    const malformed = await send(origin, "/clients/%E0%A4%A/edit");
    assert.equal(malformed.status, 404);

    // The route's own missing-record refusal carries the structured identity.
    const { hierarchyRoutes } = await import("../src/hierarchy-pages.ts");
    const routes = hierarchyRoutes(ws.store);
    await assert.rejects(
      async () => {
        await routes.clientsRecord.get!.render({ method: "GET", path: "/clients/client-99", form: {} });
      },
      (error: unknown) => {
        assert.ok(error instanceof MissingRecordError);
        assert.equal(error.message, 'No client with id "client-99"');
        assert.deepEqual(error.diagnostic, {
          kind: "missing_record",
          family: "client",
          id: "client-99",
        });
        return true;
      },
    );
    await assert.rejects(
      async () => {
        await routes.clientsRecord.get!.render({ method: "GET", path: "/clients/%E0%A4%A", form: {} });
      },
      (error: unknown) => {
        assert.ok(error instanceof MissingRecordError);
        assert.equal(error.diagnostic, undefined);
        return true;
      },
    );
  });
});
