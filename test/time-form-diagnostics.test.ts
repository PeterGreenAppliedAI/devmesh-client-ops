/** Diagnostics tests for time form parsing and placement. */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import { openReviewServer, seedSelection, openReviewWorkspace, reviewNow } from "./fixtures/time-billing-review.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { FormError } from "../src/html.ts";
import { readNewEntryForm, readTimerStartForm, readSettingsForm, readSettingsForm as rs } from "../src/time-forms.ts";
import { Page, visibleText } from "./page-reader.ts";
import { readForm, type FormPage } from "./form-page.ts";

interface Reply { readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly body: string; }
function send(base: string, options: { method?: string; path?: string; form?: Record<string, string> } = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") { headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = base; }
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject); req.end(body);
  });
}
async function seedPlacement(store: any): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-1", name: "Support", status: "active", hourlyRate: 80, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
}
function alertOf(html: string): string {
  const page = new Page(html);
  const alerts = page.having("role", "alert");
  assert.equal(alerts.length, 1, "one alert");
  return visibleText(alerts[0]);
}
function manualForm(html: string): FormPage {
  return readForm(html);
}
async function openReviewServerWithStore(store: Store): Promise<{ origin: string; close(): Promise<void> }> {
  const routes: Routes = registerRoutes(store, { now: reviewNow });
  const started: StartedServer = await startServer({ store, port: 0, routes, now: reviewNow });
  return { origin: started.origin, async close(): Promise<void> { await started.close(); } };
}
function seedPlacement2(store: any): Promise<void> {
  return (async () => {
    await store.createClient({ name: "North" });
    await store.createEngagement({ clientId: "client-1", name: "Build", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" });
    await store.createEngagement({ clientId: "client-1", name: "Support", status: "active", hourlyRate: 80, roundingRule: "quarter_hour" });
  })();
}
function controlOf(form: FormPage, name: string) {
  const c = form.controls.find((x) => x.name === name && !x.hidden);
  assert.ok(c !== undefined, `control ${name}`);
  return c;
}

describe("explicit parser control keys", () => {
  it("binds a malformed enum to its own control key", () => {
    assert.throws(() => readTimerStartForm({ startedAt: "", kind: "other", note: "Planning" }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.equal(error.message, "Kind must be one of meeting, build, prep, research, admin.");
      assert.deepEqual(error.fieldErrors, [{ field: "kind", message: "Kind must be one of meeting, build, prep, research, admin.", value: "other" }]);
      return true;
    });
  });
  it("binds malformed and overflowing integers and settings to their keys", () => {
    assert.throws(() => readNewEntryForm({ clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: "0", kind: "prep", description: "Planning", action: "confirm" }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.deepEqual(error.fieldErrors, [{ field: "minutes", message: "minutes must be a whole number of at least 1.", value: "0" }]);
      return true;
    });
    assert.throws(() => readNewEntryForm({ clientId: "client-1", engagementId: "engagement-1", date: "2026-12-18", minutes: "999999999999999999999999", kind: "prep", description: "Planning", action: "confirm" }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.equal(error.values.minutes, "999999999999999999999999");
      return true;
    });
    assert.throws(() => readSettingsForm({ weekly_target_hours: "abc", idle_prompt_minutes: "x" }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.deepEqual(error.fieldErrors, [{ field: "weekly_target_hours", message: "weekly_target_hours must be a number of at least 1.", value: "abc" }]);
      return true;
    });
  });
  it("tags manual placement refusals with the shared diagnostics", () => {
    assert.throws(() => readNewEntryForm({ clientId: "", engagementId: "", projectId: "", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" }, { engagements: [] }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.deepEqual(error.diagnostic, { kind: "placement", reason: "missing_placement" });
      return true;
    });
    assert.throws(() => readNewEntryForm({ clientId: "client-1", engagementId: "", projectId: "", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" }, { engagements: [] }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.deepEqual(error.diagnostic, { kind: "placement", reason: "blank_selector", selector: "engagementId" });
      return true;
    });
    assert.throws(() => readNewEntryForm({ clientId: "client-1", engagementId: "engagement-9", projectId: "", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" }, { engagements: [] }), (error: unknown) => {
      assert.ok(error instanceof FormError);
      assert.deepEqual(error.diagnostic, { kind: "missing_record", family: "engagement", id: "engagement-9" });
      return true;
    });
  });
});

describe("manual and Time parsing diagnostics in the rendered page", () => {
  it("D1/D2: a refused placement coexists with bad minutes, and both corrections show", async () => {
    const app = await openReviewServer();
    try {
      await seedPlacement(app.store);
      const refused = await send(app.origin, { method: "POST", path: "/new/time-entry", form: { clientId: "client-1", engagementId: "engagement-2", projectId: "project-1", date: "2026-12-18", minutes: "0", kind: "prep", description: "Planning", action: "confirm" } });
      assert.equal(refused.status, 400);
      const alert = alertOf(refused.body);
      assert.ok(alert.includes("minutes must be a whole number of at least 1."));
      assert.ok(alert.includes("Launch belongs to Build, not Support. Choose another project or select Unassigned."));
      const form = manualForm(refused.body);
      assert.equal(controlOf(form, "projectId").value, "project-1");
      assert.equal(controlOf(form, "description").value, "Planning");
      assert.equal((app.store.snapshot().timeEntries ?? []).length, 0);
    } finally { await app.close(); }
  });
  it("D2: selects Unassigned and saves the 30-minute confirmed entry without a project", async () => {
    const app = await openReviewServer();
    try {
      await seedPlacement(app.store);
      const saved = await send(app.origin, { method: "POST", path: "/new/time-entry", form: { clientId: "client-1", engagementId: "engagement-2", projectId: "", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" } });
      assert.equal(saved.status, 303);
      const entry = (app.store.snapshot().timeEntries ?? [])[0]!;
      assert.equal(entry.minutes, 30);
      assert.equal(entry.state, "confirmed");
      assert.equal(entry.engagementId, "engagement-2");
      assert.equal(entry.projectId, undefined);
    } finally { await app.close(); }
  });
  it("D4: a malformed Kind on timer start is associated with Kind and retains the note", async () => {
    const app = await openReviewServer();
    try {
      await seedSelection(app.store);
      const refused = await send(app.origin, { method: "POST", path: "/time/timer/start", form: { clientId: "client-1", kind: "other", note: "Planning", startedAt: "" } });
      assert.equal(refused.status, 400);
      const alert = alertOf(refused.body);
      assert.ok(alert.includes("Kind must be one of meeting, build, prep, research, admin."));
      const page = new Page(refused.body);
      assert.equal(page.withAttr("data-time-error-form").some((e) => e.attrs.some((x) => x.name === "data-time-error-form" && x.value === "timer-start")), true);
      const form = readForm(refused.body);
      assert.equal(controlOf(form, "kind").invalid, true);
      assert.equal(controlOf(form, "note").value, "Planning");
    } finally { await app.close(); }
  });
});

describe("placement reconciliation", () => {
  it("reconciles a reworded queued placement refusal by diagnostic identity and keeps an unavailable project selected", async () => {
    const app = await openReviewServer();
    try {
      await seedPlacement2(app.store);
      await app.store.createProject({ engagementId: "engagement-1", name: "Launch" });
      await app.store.setArchived("project", "project-1", true);
      const refused = await send(app.origin, { method: "POST", path: "/new/time-entry", form: { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" } });
      assert.equal(refused.status, 400);
      const page = new Page(refused.body);
      const form = readForm(refused.body);
      assert.equal(controlOf(form, "projectId").value, "project-1");
      assert.ok(visibleText(page.having("role", "alert")[0]).includes("Launch is unavailable. Choose another project or select Unassigned."));
    } finally { await app.close(); }
  });
  it("D2: reconciles the Support/Launch retry with 30 minutes through a reworded refused placement and saves Unassigned", async () => {
    const workspace = await openReviewWorkspace();
    let origin = "";
    let close = async (): Promise<void> => undefined;
    try {
      const store = workspace.store;
      await seedPlacement(store);
      const reworded = new Proxy(store, {
        get(target, property, receiver) {
          if (property === "createTimeEntry") {
            return async (input: Parameters<Store["createTimeEntry"]>[0]) => {
              try {
                return await target.createTimeEntry(input);
              } catch (error) {
                if (error instanceof Error) error.message = "Please revise.";
                throw error;
              }
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const routes: Routes = registerRoutes(reworded, { now: reviewNow });
      const started: StartedServer = await startServer({ store: reworded, port: 0, routes, now: reviewNow });
      origin = started.origin;
      close = async (): Promise<void> => { await started.close(); };
      const conflict = "Launch belongs to Build, not Support. Choose another project or select Unassigned.";
      const refused = await send(origin, { method: "POST", path: "/new/time-entry", form: { clientId: "client-1", engagementId: "engagement-2", projectId: "project-1", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" } });
      assert.equal(refused.status, 400);
      const alert = alertOf(refused.body);
      assert.equal(alert.replace(/\s+/gu, " ").trim(), conflict, "the alert states only the named conflict");
      const form = readForm(refused.body);
      assert.deepEqual(form.inlineErrors("projectId"), [conflict], "Project carries only the named conflict");
      assert.equal(alert.includes("Please revise."), false, "the reworded store sentence is not shown");
      const unassigned = { ...form.values, projectId: "", action: "confirm" };
      const saved = await send(origin, { method: "POST", path: "/new/time-entry", form: unassigned });
      assert.equal(saved.status, 303);
      assert.equal(saved.headers.location, "/time");
      const entries = workspace.store.snapshot().timeEntries ?? [];
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.minutes, 30);
      assert.equal(entries[0]!.state, "confirmed");
      assert.equal(entries[0]!.engagementId, "engagement-2");
      assert.equal(entries[0]!.projectId, undefined);
    } finally {
      await close();
      await workspace.close();
    }
  });
  it("reconciles a disappeared engagement independently and keeps the missing-project correction on Project", async () => {
    const app = await openReviewServer();
    try {
      await seedPlacement(app.store);
      const reversed = new Proxy(app.store, {
        get(target, property, receiver) {
          if (property === "createTimeEntry") {
            return async (input: Parameters<Store["createTimeEntry"]>[0]) => {
              const engagementId = input.engagementId;
              if (engagementId !== undefined) await target.setArchived("engagement", engagementId, true);
              return target.createTimeEntry(input);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const started = await openReviewServerWithStore(reversed);
      try {
        const refused = await send(started.origin, { method: "POST", path: "/new/time-entry", form: { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", date: "2026-12-18", minutes: "30", kind: "prep", description: "Planning", action: "confirm" } });
        assert.equal(refused.status, 400);
        const form = readForm(refused.body);
        assert.equal(controlOf(form, "engagementId").value, "", "the archived engagement displays the empty choice");
        assert.equal(controlOf(form, "projectId").value, "project-1", "the selected project stays selected");
        assert.equal(controlOf(form, "description").value, "Planning");
        const alert = alertOf(refused.body);
        assert.ok(alert.includes("Build is unavailable. Choose another engagement."), "the disappeared engagement is explained independently");
        assert.ok(alert.includes("Launch is unavailable. Choose another project or select Unassigned."), "the missing project correction is retained on Project");
        assert.deepEqual(form.inlineErrors("engagementId"), ["Build is unavailable. Choose another engagement."]);
        assert.deepEqual(form.inlineErrors("projectId"), ["Launch is unavailable. Choose another project or select Unassigned."]);
        assert.equal((app.store.snapshot().timeEntries ?? []).length, 0);
      } finally { await started.close(); }
    } finally { await app.close(); }
  });
});
