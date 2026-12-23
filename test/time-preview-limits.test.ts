/**
 * Per-editor preview limits: the configured 50-150 rate band, independent
 * historical exceptions, refused retries and the compact editor. Checks the
 * observable text and raw escaping, never markup internals.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { withDetachedPage, type BrowserPage } from "./browser-styles.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-preview-limits-"));
  roots.push(dir);
  return dir;
}
function storePath(dir: string): string {
  return join(dir, "workspace.json");
}
function send(base: string, options: { method?: string; path?: string; form?: Record<string, string> } = {}) {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** A fresh temp store with one client, two engagements and the 50-150 band. */
async function startApp(): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir());
  stores.push(store);
  await store.createClient({ name: "Northwind" });
  await store.createEngagement({ clientId: "client-1", name: "Annual", hourlyRate: 200, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-1", name: "Spring", hourlyRate: 80, roundingRule: "none" });
  await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return { store, base: server.origin };
}

function editorScope(page: Page, mode: "manual" | "timer" | "review" | "settings"): PageElement {
  const matches = page.withAttr("data-time-editor").filter((element) => element.tag === "form" && attrOf(element, "data-mode") === mode);
  assert.equal(matches.length, 1, `one ${mode} editor`);
  return matches[0]!;
}
function previewOf(page: Page, scope: PageElement): { hours: string; amount: string; state: string } {
  const read = (hook: string) => {
    const found = page.descendants(scope).find((element) => element.attrs.some((entry) => entry.name === hook));
    assert.ok(found !== undefined, `the editor shows ${hook}`);
    return found!;
  };
  return {
    hours: visibleText(read("data-preview-hours")),
    amount: visibleText(read("data-preview-amount")),
    state: attrOf(read("data-preview-amount"), "data-state"),
  };
}

async function openHtml(browser: BrowserPage, base: string, body: string, status = 400): Promise<void> {
  await browser.route(`${base}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/new/time-entry" || url.pathname === "/time/time-1") {
      await route.fulfill({ status, contentType: "text/html; charset=utf-8", body });
      return;
    }
    if (url.pathname === UI_STYLESHEET_PATH) {
      await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
      return;
    }
    await route.abort();
  });
  await browser.goto(`${base}${status === 400 ? "/new/time-entry" : "/time/time-1"}`, { waitUntil: "load" });
}

describe("per-editor preview limits", () => {
  it("D2: the server withholds an out-of-band fresh price and prices 150 and 0", async () => {
    const { base } = await startApp();
    const fresh = await send(base, { path: "/new/time-entry" });
    assert.equal(fresh.status, 200);
    const freshPage = new Page(fresh.body);
    const scope = editorScope(freshPage, "manual");
    assert.equal(attrOf(scope, "data-limit-rates") !== "", true, "the editor carries its own rate intervals");
    const form = {
      clientId: "client-1", engagementId: "engagement-2", date: "2026-12-18", minutes: "30",
      kind: "prep", type: "billable", description: "Planning", action: "confirm",
    };
    const refused = await send(base, { method: "POST", path: "/new/time-entry", form: { ...form, rate: "200" } });
    assert.equal(refused.status, 400, "a price above the band is refused and re-rendered");
    const refusedPage = new Page(refused.body);
    const shown = previewOf(refusedPage, editorScope(refusedPage, "manual"));
    assert.equal(shown.amount, "—", "an excessive submitted price withholds its amount");
    assert.equal(shown.hours, "0.50 h", "valid minutes keep their rounded hours");
    assert.equal(attrOf(refusedPage.descendants(editorScope(refusedPage, "manual")).find((e) => attrOf(e, "name") === "rate")!, "value"), "200", "the submitted text stays literal");
    assert.match(refused.body, /data-limit-rates="\[\{&quot;low&quot;:0,&quot;high&quot;:0\},\{&quot;low&quot;:50,&quot;high&quot;:150\}\]"/, "the interval data is escaped in the raw HTML");

    const accepted = await send(base, { method: "POST", path: "/new/time-entry", form: { ...form, rate: "150" } });
    assert.equal(accepted.status, 303);
    const zero = await send(base, { method: "POST", path: "/new/time-entry", form: { ...form, rate: "0", description: "Unpaid" } });
    assert.equal(zero.status, 303, "zero stays permitted as unpaid work");
  });

  it("refuses an invalid minutes and rate retry without losing the typed text", async () => {
    const { base } = await startApp();
    const form = {
      clientId: "client-1", engagementId: "engagement-2", date: "2026-12-18", minutes: "0",
      kind: "prep", type: "billable", description: "Planning", rate: "abc", action: "confirm",
    };
    const refused = await send(base, { method: "POST", path: "/new/time-entry", form });
    assert.equal(refused.status, 400);
    const page = new Page(refused.body);
    const scope = editorScope(page, "manual");
    const shown = previewOf(page, scope);
    assert.equal(shown.hours, "—", "invalid minutes withhold the rounded hours");
    assert.equal(shown.amount, "—", "an invalid submitted price withholds the amount");
    const inputs = page.descendants(scope).filter((e) => e.tag === "input");
    assert.equal(attrOf(inputs.find((e) => attrOf(e, "name") === "minutes")!, "value"), "0");
    assert.equal(attrOf(inputs.find((e) => attrOf(e, "name") === "rate")!, "value"), "abc");
  });

  it("recovers live from 200 to 150 to zero and withholds excessive minutes", async () => {
    const { base } = await startApp();
    const fresh = await send(base, { path: "/new/time-entry" });
    await withDetachedPage({ width: 1366, theme: "light" }, async (browser) => {
      await browser.route(`${base}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/new/time-entry") {
          await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: fresh.body });
          return;
        }
        if (url.pathname === UI_STYLESHEET_PATH) {
          await route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: UI_STYLE });
          return;
        }
        await route.abort();
      });
      await browser.goto(`${base}/new/time-entry`, { waitUntil: "load" });
      const form = browser.locator('form[data-time-editor][data-mode="manual"]').first();
      await form.locator('[data-placement-select="engagement"]').selectOption("engagement-2");
      await form.locator('[data-field="minutes"]').fill("30");
      await form.locator("[data-rate-input]").fill("200");
      assert.equal(await form.locator("[data-preview-amount]").innerText(), "—", "an out-of-band fresh price is withheld");
      await form.locator("[data-rate-input]").fill("150");
      assert.equal(await form.locator("[data-preview-amount]").innerText(), "$75.00", "the inclusive maximum prices the entry");
      await form.locator("[data-rate-input]").fill("0");
      assert.equal(await form.locator("[data-preview-amount]").innerText(), "$0.00", "zero still prices an unpaid entry");
      await form.locator("[data-field='minutes']").fill("1499");
      assert.equal(await form.locator("[data-field='minutes']").inputValue(), "1499", "the digits stay in the field");
      assert.equal(await form.locator("[data-preview-hours]").innerText(), "—", "an excessive fresh duration is withheld");
      assert.equal(await form.locator("[data-preview-amount]").innerText(), "—");
    });
  });

  it("keeps a historical saved entry's own explicit price and minute exception independent of new entries", async () => {
    const directory = tempDir();
    writeFileSync(storePath(directory), JSON.stringify({
      schemaVersion: 7,
      clients: [{ id: "client-1", name: "Northwind", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Spring", objectives: "", status: "active", hourlyRate: 80, roundingRule: "none" }],
      projects: [{ id: "project-1", engagementId: "engagement-1", name: "Website", objectives: "", status: "planned" }],
      tasks: [], items: [], meetings: [], transcripts: [], activity: [], nextActivityId: 1,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "", lowest_hourly_rate: 50, highest_hourly_rate: 150 },
      timeEntries: [{
        id: "time-1", date: "2026-12-18", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1",
        minutes: 1500, kind: "prep", type: "billable", rate: 12000, roundingRule: "none",
        description: "Historical", invoiceNumber: "", state: "confirmed", source: "manual",
      }],
      runningTimer: null, nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 2 },
    }), "utf8");
    const store = await openStore(directory);
    stores.push(store);
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const opened = await send(server.origin, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const page = new Page(opened.body);
    const scope = editorScope(page, "review");
    const opening = previewOf(page, scope);
    assert.equal(opening.amount, "$300000.00", "the historical saved entry keeps its own explicit price and minutes");
    const unrelated = await send(server.origin, { method: "POST", path: "/time/time-1", form: { id: "time-1", description: "Corrected" } });
    assert.equal(unrelated.status, 303, "an unchanged historical pair stays accepted");
  });

  it("keeps an unchanged historical stopped-timer duration priced and withholds a different excessive one", async () => {
    const directory = tempDir();
    writeFileSync(storePath(directory), JSON.stringify({
      schemaVersion: 7,
      clients: [{ id: "client-1", name: "Northwind", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" }],
      engagements: [{ id: "engagement-1", clientId: "client-1", name: "Spring", objectives: "", status: "active", hourlyRate: 80, roundingRule: "none" }],
      projects: [{ id: "project-1", engagementId: "engagement-1", name: "Website", objectives: "", status: "planned" }],
      tasks: [], items: [], meetings: [], transcripts: [], activity: [], nextActivityId: 1,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "", lowest_hourly_rate: 50, highest_hourly_rate: 150 },
      timeEntries: [{
        id: "time-1", date: "2026-12-18", clientId: "client-1", engagementId: "engagement-1", projectId: "project-1",
        minutes: 1500, kind: "prep", type: "billable", rate: 12000, roundingRule: "none",
        description: "Historical stopped timer", invoiceNumber: "", state: "draft", source: "timer",
        startedAt: "2026-12-18T08:00:00.000Z", endedAt: "2026-12-18T09:00:00.000Z",
      }],
      runningTimer: null, nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 2 },
    }), "utf8");
    const store = await openStore(directory);
    stores.push(store);
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const opened = await send(server.origin, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const page = new Page(opened.body);
    const scope = editorScope(page, "timer");
    assert.equal(attrOf(page.descendants(scope).find((e) => attrOf(e, "name") === "minutes")!, "value"), "1500", "the saved stopped-timer minutes stay literal");
    const opening = previewOf(page, scope);
    assert.equal(opening.hours, "25.00 h", "the unchanged historical stopped-timer duration keeps its rounded hours");
    assert.equal(opening.amount, "$300000.00", "the unchanged historical stopped-timer duration keeps its amount");

    const refused = await send(server.origin, { method: "POST", path: "/time/time-1", form: { id: "time-1", minutes: "1499" } });
    assert.equal(refused.status, 400, "a changed excessive duration is refused");
    const refusedPage = new Page(refused.body);
    const refusedScope = editorScope(refusedPage, "timer");
    assert.equal(attrOf(refusedPage.descendants(refusedScope).find((e) => attrOf(e, "name") === "minutes")!, "value"), "1499", "the refused minutes text stays literal");
    const withheld = previewOf(refusedPage, refusedScope);
    assert.equal(withheld.hours, "—", "a different excessive duration withholds the rounded hours");
    assert.equal(withheld.amount, "—", "a different excessive duration withholds the amount");
  });
});
