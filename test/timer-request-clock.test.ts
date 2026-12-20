/**
 * The registered rendering clock is the single configuration the HTTP server
 * needs: `startServer({ store, port: 0, routes: registerRoutes(store, { now }) })`
 * serves the timer bar and the replacement warnings from that one clock, and an
 * explicit server clock still wins over the table's provider. One request reads
 * the clock once lazily and every part of the response shares that instant, so
 * the bar and the scoped Start timer dialog can never state different minutes.
 *
 * D1: the table's clock alone drives the project page's bar and warning.
 * D2: an explicit server clock alone drives the engagement page's bar and dialog.
 * D3: the registered Time page reads one shared instant per request, so two
 *     successive responses take exactly two rendering-clock calls.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type ServerOptions, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "timer-request-clock-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(base: string, path: string): Promise<Reply> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method: "GET",
        path,
        headers: { host: url.host, "content-length": 0 },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** The store's own fixed commit clock: one instant for every seeded write. */
const STARTED_AT = new Date("2026-12-18T09:00:00.000Z");

/** A store seeded with one client, engagement and project and a running timer. */
async function seeded(): Promise<Store> {
  const store = await openStore(tempDir(), { now: () => new Date(STARTED_AT) });
  stores.push(store);
  const client = await store.createClient({ name: "Northwind" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Build", status: "active" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Rollout", status: "active" });
  const started = await store.startTimer({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    kind: "research",
  });
  assert.equal(started.startedAt, STARTED_AT.toISOString(), "the timer started at the store's own commit clock");
  return store;
}

/** A rendering clock that counts every read and answers with its current instant. */
interface RenderingClock {
  readonly now: () => Date;
  readonly calls: () => number;
  readonly set: (instant: Date) => void;
}

function countedClock(first: Date): RenderingClock {
  let instant = first;
  let calls = 0;
  return {
    now: () => {
      calls += 1;
      return new Date(instant);
    },
    calls: () => calls,
    set: (next: Date) => {
      instant = next;
    },
  };
}

/** Start one loopback server over the seeded store; the caller chooses its clock. */
async function serve(
  store: Store,
  routes: Routes,
  clock?: () => Date,
): Promise<{ base: string }> {
  const options: ServerOptions = clock === undefined ? { store, port: 0, routes } : { store, port: 0, routes, now: clock };
  const server = await startServer(options);
  servers.push(server);
  return { base: server.origin };
}

/** The elapsed text the header timer bar serves, read from its own clock element. */
function barElapsed(html: string): string {
  const page = new Page(html);
  const bar = page.withAttr("data-timer")[0];
  assert.ok(bar !== undefined, "the page serves the running timer bar");
  const clock = page.within(bar, "data-timer-clock")[0];
  assert.ok(clock !== undefined, "the timer bar carries its clock element");
  return visibleText(clock);
}

/** The replacement warning inside the scoped Start timer dialog a page serves. */
function dialogWarning(html: string, prefix: string): string {
  const page = new Page(html);
  const dialog = page
    .withAttr("data-start-timer-dialog")
    .find((element) => attrOf(element, "data-start-timer-dialog") === prefix);
  assert.ok(dialog !== undefined, `the page serves the ${prefix} Start timer dialog`);
  const warning = page.within(dialog, "data-replacement-text")[0];
  assert.ok(warning !== undefined, `the ${prefix} dialog warns about the running session`);
  return visibleText(warning);
}

describe("timer request clock", () => {
  it("D1: the registered routes' clock alone drives the timer bar and the project warning", async () => {
    const store = await seeded();
    const clock = countedClock(new Date("2026-12-18T09:10:00.000Z"));
    const routes = registerRoutes(store, { now: clock.now });
    const { base } = await serve(store, routes);

    const reply = await send(base, "/projects/project-1");
    assert.equal(reply.status, 200, "the project page answers 200");
    assert.equal(barElapsed(reply.body), "00:10:00", "the bar shows the registered clock's ten minutes");
    assert.equal(
      dialogWarning(reply.body, "project-project-1"),
      "Starting a new timer saves the current 10 minutes of research as a draft.",
      "the project dialog's warning agrees with the bar's instant",
    );
  });

  it("D2: an explicit server request clock drives the engagement bar and its dialog", async () => {
    const store = await seeded();
    const routes = registerRoutes(store);
    const serverClock = (): Date => new Date("2026-12-18T09:43:18.000Z");
    const { base } = await serve(store, routes, serverClock);

    const reply = await send(base, "/engagements/engagement-1");
    assert.equal(reply.status, 200, "the engagement page answers 200");
    assert.equal(barElapsed(reply.body), "00:43:18", "the bar shows the explicit server clock's instant");
    assert.equal(
      dialogWarning(reply.body, "engagement-engagement-1"),
      "Starting a new timer saves the current 43 minutes of research as a draft.",
      "the engagement dialog's warning reads the same request instant as the bar",
    );
  });

  it("D3: each Time request reads the shared instant once from the registered clock", async () => {
    const store = await seeded();
    let calls = 0;
    const first = Date.UTC(2026, 11, 18, 9, 10);
    const routes = registerRoutes(store, {
      now: () => {
        const instant = new Date(first + calls * 60_000);
        calls += 1;
        return instant;
      },
    });
    const { base } = await serve(store, routes);

    const firstReply = await send(base, "/time");
    assert.equal(firstReply.status, 200, "the Time page answers 200");
    assert.equal(barElapsed(firstReply.body), "00:10:00", "the first response shows the first rendering instant");
    assert.match(dialogWarning(firstReply.body, "time"), /10 minutes of research/u, "the first warning states ten minutes");
    assert.equal(calls, 1, "one Time response reads the registered clock exactly once");

    const secondReply = await send(base, "/time");
    assert.equal(secondReply.status, 200, "the second Time page answers 200");
    assert.equal(barElapsed(secondReply.body), "00:11:00", "the second response shows the advanced instant");
    assert.match(dialogWarning(secondReply.body, "time"), /11 minutes of research/u, "the second warning states eleven minutes");
    assert.equal(calls, 2, "two Time responses in total read the registered clock twice");
  });
});
