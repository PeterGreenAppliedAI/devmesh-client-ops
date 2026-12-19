/**
 * Registered-server tests for the Home weekly summary: the same confirmed
 * week Time shows, composed between the attention tiles and the agenda,
 * read through the weekly panel's own hooks at the controlled December
 * clock, plus its shortcuts' real destinations.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "home-time-"));
  roots.push(dir);
  return dir;
}

interface Clock {
  readonly now: () => Date;
}

async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const routes: Routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

function get(base: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "GET", path, headers: { host: url.host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** The visible text of the element carrying one hook. */
function valueOf(body: string, hook: string): string {
  const at = body.indexOf(hook);
  assert.ok(at >= 0, `the page carries ${hook}`);
  const rest = body.slice(at);
  const text = rest.slice(rest.indexOf(">") + 1, rest.indexOf("</"));
  return text.replace(/<[^>]*>/gu, "").replace(/&amp;/gu, "&").trim();
}

async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ weekly_target_hours: 25 });
  const day = "2026-12-18";
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 90, kind: "build", type: "billable",
    state: "confirmed", source: "manual", description: "Workshop preparation",
  });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 30, kind: "research", type: "learning",
    state: "confirmed", source: "manual", description: "Reading",
  });
  await store.createTimeEntry({
    clientId: "client-1", engagementId: "engagement-1", date: day, minutes: 60, kind: "research",
    state: "draft", source: "manual", description: "Research",
  });
  await store.createTask({ clientId: "client-1", engagementId: "engagement-1", title: "Draft the quarterly plan", dueDate: "2026-12-16" });
}

/** The weekly panel's own shortcuts, so the rail and menus cannot satisfy a check. */
function weeklyLinks(body: string): readonly (readonly [string, string])[] {
  return [...body.matchAll(/href="([^"]+)"[^>]*data-week-link="([^"]+)"/gu)].map((m) => [m[2]!, m[1]!] as const);
}

describe("registered Home weekly summary", () => {
  it("shows the same confirmed week as Time, with its real shortcuts", async () => {
    const clock = { now: () => new Date(Date.UTC(2026, 11, 18, 9, 0)) };
    const { store, base } = await startApp(clock);
    await seed(store);

    const home = await get(base, "/");
    assert.equal(home.status, 200);
    assert.match(home.body, /data-week-panel="home"/, "Home draws the Home variant of the weekly panel");
    assert.equal(valueOf(home.body, "data-week-range"), "14\u201320 Dec", "the reference week's range");
    assert.equal(valueOf(home.body, "data-week-total"), "2 h", "the confirmed total");
    assert.equal(valueOf(home.body, "data-week-target"), "of 25 h target", "the configured target");
    assert.equal(valueOf(home.body, "data-week-billable"), "1.5 h", "the billable hours");
    assert.equal(valueOf(home.body, "data-week-drafts"), "1", "one draft to confirm");
    assert.equal(valueOf(home.body, "data-week-unbilled"), "1.5 h", "the unbilled confirmed hours");
    assert.match(home.body, /<div[^>]*data-week-percent="8"[^>]*role="meter"|<div[^>]*role="meter"[^>]*data-week-percent="8"/u);
    const days = [...home.body.matchAll(/data-day="([0-9-]+)"/gu)].map((m) => m[1]);
    assert.deepEqual(days, [
      "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20",
    ], "seven ordered days of the reference week");

    assert.deepEqual(weeklyLinks(home.body), [
      ["log-time", "/new/time-entry"],
      ["open-time", "/time"],
      ["drafts", "/time#drafts"],
      ["unbilled", "/time#unbilled"],
      ["invoice-preview", "/time/invoice-memo"],
    ], "the weekly shortcuts keep their real destinations");
    assert.match(home.body, /href="\/kanban"/u, "Open board still opens /kanban");

    const atTiles = home.body.indexOf('class="stats"');
    const atWeek = home.body.indexOf('data-week-panel="home"');
    const atGrid = home.body.indexOf('class="home-grid');
    assert.ok(atTiles >= 0 && atWeek > atTiles && atGrid > atWeek, "the weekly panel lies between tiles and grid");

    const time = await get(base, "/time");
    assert.equal(time.status, 200);
    assert.match(time.body, /data-week-panel="time"/);
    assert.equal(valueOf(time.body, "data-week-total"), "2 h", "Time shows the same total");
    assert.equal(valueOf(time.body, "data-week-billable"), "1.5 h", "Time shows the same billable hours");

    await store.updateTimeSettings({ ...store.snapshot().settings!, weekly_target_hours: 30 });
    const reloaded = await get(base, "/");
    assert.equal(valueOf(reloaded.body, "data-week-target"), "of 30 h target", "Home shows the changed target on reload");
  });

  it("shows zero hours and the configured target for an empty week, and stays read-only", async () => {
    const clock = { now: () => new Date(Date.UTC(2026, 11, 18, 9, 0)) };
    const { store, base } = await startApp(clock);
    await store.updateTimeSettings({ weekly_target_hours: 25 });
    const first = await get(base, "/");
    assert.equal(first.status, 200);
    assert.match(first.body, /data-week-panel="home"/, "an empty workspace still shows the weekly panel");
    assert.equal(valueOf(first.body, "data-week-total"), "0 h", "an empty week shows zero hours");
    assert.equal(valueOf(first.body, "data-week-target"), "of 25 h target", "with the configured target");
    assert.equal(valueOf(first.body, "data-week-drafts"), "0");
    assert.equal(valueOf(first.body, "data-week-unbilled"), "0 h");
    const state = JSON.stringify(store.snapshot());
    const second = await get(base, "/");
    assert.equal(JSON.stringify(store.snapshot()), state, "a Home GET leaves the stored state unchanged");
    assert.match(second.body, /data-week-today="2026-12-18"/u, "the reference day is the injected local calendar day");
  });
});
