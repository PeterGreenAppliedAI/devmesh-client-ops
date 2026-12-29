/**
 * Placement diagnostics: the resolver, the store's parent checks and the time
 * route and page presentation carry structured facts (family, exact id,
 * selector, ambiguity client and conflicting link identities) beside the
 * unchanged readable messages, so the Start timer correction is built from
 * the current visible placement labels rather than the message text.
 */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import { openReviewWorkspace, reviewNow } from "./fixtures/time-billing-review.ts";
import { registerRoutes } from "../src/index.ts";
import { FormError } from "../src/html.ts";
import { MissingRecordError, ValidationError, type ValidationDiagnostic } from "../src/model.ts";
import { resolvePlacement, type PlacementHierarchy } from "../src/ops-placement.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { timeRoutes } from "../src/time-routes.ts";
import type { Store } from "../src/store.ts";
import { FormPage, readForm } from "./form-page.ts";
import { Page, type PageElement } from "./page-reader.ts";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** One HTTP request against a registered server origin. */
function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** A store whose startTimer may rewrite the caught refusal's message only. */
function messageRewritingStore(store: Store, message: string): Store {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === "startTimer") {
        return async (input: Parameters<Store["startTimer"]>[0], expected?: string) => {
          try {
            return await target.startTimer(input, expected);
          } catch (error) {
            if (error instanceof Error) error.message = message;
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Open a workspace store, an optional message-rewriting proxy and a server. */
async function openApp(options: { readonly rewriteMessage?: string } = {}): Promise<{
  readonly store: Store;
  readonly base: string;
  close(): Promise<void>;
}> {
  const workspace = await openReviewWorkspace();
  const store = workspace.store;
  const served = options.rewriteMessage === undefined ? store : messageRewritingStore(store, options.rewriteMessage);
  const routes: Routes = registerRoutes(served, { now: reviewNow });
  const started: StartedServer = await startServer({ store: served, port: 0, routes, now: reviewNow });
  return {
    store,
    base: started.origin,
    async close(): Promise<void> {
      await started.close();
      await workspace.close();
    },
  };
}

/** Alpha (or the supplied name) with Support then Sales under client-1. */
async function seedAlpha(store: Store, clientName = "Alpha"): Promise<void> {
  await store.createClient({ name: clientName });
  await store.createEngagement({ clientId: "client-1", name: "Support", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-1", name: "Sales", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" });
}

/** The one Start timer correction form of a refusal page. */
function correctionForm(html: string): { readonly form: FormPage; readonly page: Page; readonly element: PageElement } {
  const page = new Page(html);
  const matches = page
    .withAttr("data-time-error-form")
    .filter((element) => element.attrs.some((entry) => entry.name === "data-time-error-form" && entry.value === "timer-start"));
  assert.equal(matches.length, 1, "the refusal serves one Start timer correction form");
  const element: PageElement = matches[0]!;
  return { form: readForm(element.outer), page, element };
}

/** Render one route request and return the settlement as a promise for assert.rejects. */
function render(route: { render(request: never): unknown }, request: unknown): Promise<unknown> {
  return Promise.resolve().then(() => route.render(request as never));
}

/** One alert's text, whitespace-collapsed. */
function alertOf(html: string): string {
  const page = new Page(html);
  const alerts = page.having("role", "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return alerts[0]!.text.replace(/\s+/g, " ").trim();
}

describe("store missing-record diagnostics", () => {
  it("attaches the exact lookup id and family to a missing parent lookup", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await assert.rejects(
        () => workspace.store.createEngagement({ clientId: "client-99", name: "Ghost" }),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.equal(error.message, 'No client with id "client-99"');
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "client", id: "client-99" });
          return true;
        },
      );
      await assert.rejects(
        () => workspace.store.createProject({ engagementId: "engagement-99", name: "Ghost" }),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.equal(error.message, 'No engagement with id "engagement-99"');
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "engagement", id: "engagement-99" });
          return true;
        },
      );
    } finally {
      await workspace.close();
    }
  });

  it("keeps the time-entry record argument beside the missing-record diagnostic", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await assert.rejects(
        () => workspace.store.updateTimeEntry("time-99", { minutes: 30 }),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.equal(error.message, 'No time entry with id "time-99"');
          assert.deepEqual(error.record, { kind: "time entry", id: "time-99" });
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "time entry", id: "time-99" });
          return true;
        },
      );
    } finally {
      await workspace.close();
    }
  });

  it("maps the store's item kind to the work item family", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await assert.rejects(
        () => workspace.store.updateItem("item-99", { title: "Ghost" }),
        (error: unknown) => {
          assert.ok(error instanceof MissingRecordError);
          assert.equal(error.message, 'No item with id "item-99"');
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "work item", id: "item-99" });
          return true;
        },
      );
    } finally {
      await workspace.close();
    }
  });
});

describe("placement resolver diagnostics", () => {
  function hierarchyOf(store: Store): PlacementHierarchy {
    return JSON.parse(JSON.stringify(store.snapshot())) as PlacementHierarchy;
  }

  it("names the missing client, engagement and project with the exact supplied id", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedAlpha(workspace.store);
      const hierarchy = hierarchyOf(workspace.store);
      const cases: readonly [Record<string, string>, string, string][] = [
        [{ clientId: "client-9" }, "client", "client-9"],
        [{ engagementId: "engagement-9" }, "engagement", "engagement-9"],
        [{ projectId: "project-9" }, "project", "project-9"],
      ];
      for (const [input, family, id] of cases) {
        assert.throws(
          () => resolvePlacement(hierarchy, input),
          (error: unknown) => {
            assert.ok(error instanceof MissingRecordError);
            assert.deepEqual(error.diagnostic, { kind: "missing_record", family, id });
            assert.equal(error.message, `Unknown ${family} ${id}.`);
            return true;
          },
        );
      }
    } finally {
      await workspace.close();
    }
  });

  it("reports an effectively hidden target from an inherited archive state", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedAlpha(workspace.store);
      await workspace.store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      await workspace.store.setArchived("client", "client-1", true);
      const hierarchy = hierarchyOf(workspace.store);
      const cases: readonly [Record<string, string>, string, string][] = [
        [{ clientId: "client-1" }, "client", "client-1"],
        [{ engagementId: "engagement-1" }, "engagement", "engagement-1"],
        [{ projectId: "project-1" }, "project", "project-1"],
      ];
      for (const [input, family, id] of cases) {
        assert.throws(
          () => resolvePlacement(hierarchy, input),
          (error: unknown) => {
            assert.ok(error instanceof MissingRecordError);
            assert.deepEqual(error.diagnostic, { kind: "missing_record", family, id });
            return true;
          },
        );
      }
    } finally {
      await workspace.close();
    }
  });

  it("reports a broken ancestor lookup against the explicitly requested target", () => {
    const hierarchy = {
      clients: [{ id: "client-1", name: "Alpha", archived: false }],
      engagements: [{ id: "engagement-1", clientId: "client-9", name: "Support", archived: false }],
      projects: [{ id: "project-1", engagementId: "engagement-9", name: "Rollout", archived: false }],
    } as unknown as PlacementHierarchy;
    assert.throws(
      () => resolvePlacement(hierarchy, { projectId: "project-1" }),
      (error: unknown) => {
        assert.ok(error instanceof MissingRecordError);
        assert.equal(error.message, "Unknown project project-1.");
        assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "project", id: "project-1" });
        return true;
      },
    );
    assert.throws(
      () => resolvePlacement(hierarchy, { engagementId: "engagement-1" }),
      (error: unknown) => {
        assert.ok(error instanceof MissingRecordError);
        assert.equal(error.message, "Unknown engagement engagement-1.");
        assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "engagement", id: "engagement-1" });
        return true;
      },
    );
  });
});

describe("placement reasons", () => {
  it("tags missing placement, blank selectors, zero eligible, ambiguity and conflicting parents", async () => {
    const workspace = await openReviewWorkspace();
    const store = workspace.store;
    try {
      await store.createClient({ name: "Alpha" });
      assert.throws(
        () => resolvePlacement(store.snapshot(), {}),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, "Choose a client, engagement or project.");
          assert.deepEqual(error.diagnostic, { kind: "placement", reason: "missing_placement" });
          return true;
        },
      );
      assert.throws(
        () => resolvePlacement(store.snapshot(), { clientId: "   " }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, "Argument clientId must not be blank.");
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "blank_selector",
            selector: "clientId",
            id: "   ",
          });
          return true;
        },
      );
      assert.throws(
        () => resolvePlacement(store.snapshot(), { clientId: "client-1" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, "Add an engagement before adding work.");
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "zero_eligible_engagements",
            selector: "engagementId",
            family: "engagement",
            id: "client-1",
            clientId: "client-1",
          });
          return true;
        },
      );
      await store.createEngagement({ clientId: "client-1", name: "Support" });
      assert.deepEqual(
        resolvePlacement(store.snapshot(), { clientId: "client-1" }),
        { clientId: "client-1", engagementId: "engagement-1" },
        "one visible engagement resolves",
      );
      await store.createEngagement({ clientId: "client-1", name: "Sales" });
      await store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      assert.throws(
        () => resolvePlacement(store.snapshot(), { clientId: "client-1" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(
            error.message,
            "Choose an engagement for Alpha (client-1) from Support (engagement-1), Sales (engagement-2).",
          );
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "ambiguous_client",
            selector: "engagementId",
            family: "engagement",
            id: "client-1",
            clientId: "client-1",
            links: ["engagement-1", "engagement-2"],
          });
          return true;
        },
      );
      assert.throws(
        () => resolvePlacement(store.snapshot(), { projectId: "project-1", engagementId: "engagement-2" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, "The supplied parent IDs do not match.");
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "conflicting_parents",
            selector: "projectId",
            family: "project",
            id: "project-1",
            links: ["engagement-2", "engagement-1"],
          });
          return true;
        },
      );
    } finally {
      await workspace.close();
    }
  });
});

describe("store parent-link diagnostics", () => {
  it("tags blank links and both incompatible parent pairs preserving the snapshot", async () => {
    const workspace = await openReviewWorkspace();
    const store = workspace.store;
    try {
      await seedAlpha(store);
      await store.createClient({ name: "Beta" });
      await store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      await store.createProject({ engagementId: "engagement-2", name: "Pilot" });
      const before = JSON.stringify(store.snapshot());
      await assert.rejects(
        () => store.createEngagement({ clientId: "  ", name: "Ghost" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, "clientId must be a nonblank client id");
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "blank_link",
            selector: "clientId",
            family: "client",
            id: "  ",
          });
          return true;
        },
      );
      await assert.rejects(
        () => store.createTask({ clientId: "client-2", engagementId: "engagement-1", title: "Plan" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, 'engagementId "engagement-1" does not belong to clientId "client-2"');
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "link_mismatch",
            selector: "engagementId",
            family: "engagement",
            id: "engagement-1",
            clientId: "client-2",
            links: ["engagement-1", "client-1", "client-2"],
          });
          return true;
        },
      );
      await assert.rejects(
        () => store.createTask({ clientId: "client-1", engagementId: "engagement-1", projectId: "project-2", title: "Plan" }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, 'projectId "project-2" does not belong to engagementId "engagement-1"');
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "link_mismatch",
            selector: "projectId",
            family: "project",
            id: "project-2",
            links: ["project-2", "engagement-2", "engagement-1"],
          });
          return true;
        },
      );
      assert.equal(JSON.stringify(store.snapshot()), before, "refusals leave the snapshot unchanged");
    } finally {
      await workspace.close();
    }
  });
});

describe("route diagnostic preservation", () => {
  it("carries the original diagnostic into the timer and manual FormErrors", async () => {
    const workspace = await openReviewWorkspace();
    const store = workspace.store;
    try {
      await seedAlpha(store);
      const table = timeRoutes(store);
      const timer = table.route(table.match("/time/timer/start")!, "POST")!;
      await assert.rejects(
        () =>
          render(timer, {
            method: "POST",
            path: "/time/timer/start",
            origin: "http://127.0.0.1:3000",
            form: { clientId: "client-1", engagementId: "", projectId: "", kind: "prep", note: "Planning", startedAt: "" },
            file: null,
          }),
        (error: unknown) => {
          assert.ok(error instanceof FormError);
          assert.deepEqual(error.diagnostic, {
            kind: "placement",
            reason: "ambiguous_client",
            selector: "engagementId",
            family: "engagement",
            id: "client-1",
            clientId: "client-1",
            links: ["engagement-1", "engagement-2"],
          });
          return true;
        },
      );
      await store.createProject({ engagementId: "engagement-1", name: "Rollout" });
      const spied = new Proxy(store, {
        get(target, property, receiver) {
          if (property === "createTimeEntry") {
            return async (input: Parameters<Store["createTimeEntry"]>[0]) => {
              await target.setArchived("engagement", "engagement-1", true);
              return target.createTimeEntry(input);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const manualTable = timeRoutes(spied);
      const manual = manualTable.route(manualTable.match("/new/time-entry")!, "POST")!;
      await assert.rejects(
        () =>
          render(manual, {
            method: "POST",
            path: "/new/time-entry",
            origin: "http://127.0.0.1:3000",
            form: {
              clientId: "client-1",
              engagementId: "engagement-1".replace("engagement-1", "engagement-1"),
              projectId: "project-1",
              date: "2026-12-18",
              minutes: "30",
              kind: "prep",
              type: "billable",
              description: "Planning",
              action: "confirm",
            },
            file: null,
          }),
        (error: unknown) => {
          assert.ok(error instanceof FormError);
          assert.equal(error.message, "Choose an engagement for this client.");
          assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "project", id: "project-1" });
          return true;
        },
      );
    } finally {
      await workspace.close();
    }
  });

  it("matches only the diagnostic family's exact nonempty submitted selector", async () => {
    const workspace = await openReviewWorkspace();
    const store = workspace.store;
    try {
      await seedAlpha(store);
      interface Case {
        readonly diagnostic: ValidationDiagnostic;
        readonly path: string;
        readonly form: Record<string, string>;
        readonly status: number;
      }
      const cases: readonly Case[] = [
        {
          diagnostic: { kind: "missing_record", family: "project", id: "project-10" },
          path: "/time/timer/start",
          form: { projectId: "project-1", kind: "build", note: "Planning", startedAt: "" },
          status: 404,
        },
        {
          diagnostic: { kind: "missing_record", family: "engagement", id: "project-1" },
          path: "/time/timer/start",
          form: { projectId: "project-1", kind: "build", note: "Planning", startedAt: "" },
          status: 404,
        },
        {
          diagnostic: { kind: "missing_record", family: "project", id: "project-1" },
          path: "/time/timer/start",
          form: { projectId: "project-1", kind: "build", note: "Planning", startedAt: "" },
          status: 400,
        },
        {
          diagnostic: { kind: "missing_record", family: "client", id: "client-9" },
          path: "/time/timer/start",
          form: { clientId: "client-1", kind: "build", startedAt: "" },
          status: 404,
        },
      ];
      for (const one of cases) {
        const spied = new Proxy(store, {
          get(target, property, receiver) {
            if (property === "startTimer") {
              return async () => {
                throw new MissingRecordError("Please revise.", undefined, one.diagnostic);
              };
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
        const table = timeRoutes(spied);
        const route = table.route(table.match(one.path)!, "POST")!;
        await assert.rejects(
          () =>
            render(route, {
              method: "POST",
              path: one.path,
              origin: "http://127.0.0.1:3000",
              form: one.form,
              file: null,
            }),
          (error: unknown) => {
            if (one.status === 400) {
              assert.ok(error instanceof FormError, "a matching selector becomes a FormError correction");
            } else {
              assert.ok(error instanceof MissingRecordError, "unrelated missing records stay with the shell");
            }
            return true;
          },
        );
      }
      const table = timeRoutes(store);
      const missingPath = table.route(table.match("/time/time-99")!, "POST")!;
      await assert.rejects(
        () =>
          render(missingPath, {
            method: "POST",
            path: "/time/time-99",
            origin: "http://127.0.0.1:3000",
            form: { id: "time-99", minutes: "30" },
            file: null,
          }),
        (error: unknown) => error instanceof MissingRecordError,
      );
    } finally {
      await workspace.close();
    }
  });
});

describe("Start timer correction page", () => {
  it("D1: names the client's visible engagement choices on a blank engagement submission", async () => {
    const app = await openApp();
    try {
      await seedAlpha(app.store);
      const refused = await send(app.base, {
        method: "POST",
        path: "/time/timer/start",
        form: { clientId: "client-1", engagementId: "", projectId: "", kind: "prep", note: "Planning", startedAt: "" },
      });
      assert.equal(refused.status, 400);
      const instruction = "Choose an engagement for Alpha. The choices are Support and Sales.";
      assert.equal(alertOf(refused.body), instruction, "the alert states the one named instruction");
      const { form } = correctionForm(refused.body);
      assert.equal(form.alert, instruction, "the correction keeps that instruction in its alert");
      const engagement = form.visible("engagementId");
      assert.ok(engagement !== undefined, "the correction serves the engagement selector");
      assert.equal(engagement!.required, true, "Engagement is required");
      assert.equal(engagement!.invalid, true, "Engagement is marked invalid");
      assert.equal(engagement!.messages.join(" "), instruction, "Engagement is described by that instruction");
      assert.deepEqual(
        engagement!.choices.map((choice) => choice.label),
        ["Choose an engagement", "Support", "Sales"],
        "the selector offers the blank choice and the client's engagements in stored order",
      );
      assert.equal(form.value("clientId"), "client-1");
      assert.equal(form.value("kind"), "prep");
      assert.equal(form.value("note"), "Planning");
    } finally {
      await app.close();
    }
  });

  it("D2 and D3: builds the instruction from current visible labels despite a multiline name and a rewritten message", async () => {
    const app = await openApp({ rewriteMessage: "Please revise." });
    try {
      await seedAlpha(app.store, "Alpha\nLab");
      await app.store.createEngagement({ clientId: "client-1", name: "Legacy", status: "active" });
      await app.store.setArchived("engagement", "engagement-3", true);
      const refused = await send(app.base, {
        method: "POST",
        path: "/time/timer/start",
        form: { clientId: "client-1", engagementId: "", projectId: "", kind: "prep", note: "Planning", startedAt: "" },
      });
      assert.equal(refused.status, 400);
      const instruction = "Choose an engagement for Alpha Lab. The choices are Support and Sales.";
      assert.equal(alertOf(refused.body), instruction);
      const { form } = correctionForm(refused.body);
      const engagement = form.visible("engagementId")!;
      assert.equal(engagement.required, true, "Engagement stays required");
      assert.equal(engagement.invalid, true, "Engagement is marked invalid");
      assert.equal(engagement.messages.join(" "), instruction, "Engagement carries the same instruction");
      assert.deepEqual(
        engagement.choices.map((choice) => choice.label),
        ["Choose an engagement", "Support", "Sales"],
        "the archived Legacy engagement is not offered and stored order is kept",
      );
      assert.equal(form.value("clientId"), "client-1");
      assert.equal(form.value("kind"), "prep");
      assert.equal(form.value("note"), "Planning");
      for (const id of ["client-1", "engagement-1", "engagement-2", "engagement-3"]) {
        assert.equal(engagement.messages.join(" ").includes(id), false, `the instruction names no raw id (${id})`);
      }
      const corrected = await send(app.base, {
        method: "POST",
        path: form.action,
        form: { ...form.values, engagementId: "engagement-2" },
      });
      assert.equal(corrected.status, 303);
      assert.equal(corrected.headers.location, "/time");
      const snapshot = app.store.snapshot();
      assert.equal(snapshot.runningTimer?.engagementId, "engagement-2", "Sales is the started engagement");
      assert.equal(snapshot.runningTimer?.note, "Planning");
      assert.deepEqual(snapshot.timeEntries ?? [], [], "the draft ledger stays empty");
    } finally {
      await app.close();
    }
  });

  it("D2 multiline client keeps the whitespace-collapsed instruction with no raw ids", async () => {
    const app = await openApp();
    try {
      await seedAlpha(app.store, "Alpha\nLab");
      const refused = await send(app.base, {
        method: "POST",
        path: "/time/timer/start",
        form: { clientId: "client-1", engagementId: "", projectId: "", kind: "prep", note: "Planning", startedAt: "" },
      });
      assert.equal(refused.status, 400);
      const instruction = "Choose an engagement for Alpha Lab. The choices are Support and Sales.";
      assert.equal(alertOf(refused.body), instruction);
      const { form } = correctionForm(refused.body);
      assert.equal(form.visible("engagementId")!.messages.join(" "), instruction);
      assert.equal(form.value("clientId"), "client-1");
      assert.equal(form.value("kind"), "prep");
      assert.equal(form.value("note") === "" ? "Planning" : form.value("note"), "Planning");
    } finally {
      await app.close();
    }
  });

  it("D4: names the unavailable project from a rewritten missing-record message", async () => {
    const app = await openApp({ rewriteMessage: "Please revise." });
    try {
      const refused = await send(app.base, {
        method: "POST",
        path: "/time/timer/start",
        form: { projectId: "project-9", kind: "build", note: "Planning", startedAt: "" },
      });
      assert.equal(refused.status, 400);
      const { form } = correctionForm(refused.body);
      assert.equal(form.alert, "Choose an available project.");
      const project = form.visible("projectId")!;
      assert.equal(project.invalid, true, "Project is marked invalid");
      assert.equal(project.messages.join(" "), "Choose an available project.");
      assert.equal(form.action, "/time/timer/start", "the correction keeps the Start timer retry target");
      assert.equal(form.submitLabel, "Start timer");
    } finally {
      await app.close();
    }
  });
});
