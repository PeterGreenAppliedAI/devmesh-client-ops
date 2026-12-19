/**
 * Registered-server tests for the Time ledger composition: the controlled-clock
 * D3 sequence, the corrected Time forms, the memo heading and the stopped-draft
 * fragment destination.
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
  const dir = mkdtempSync(join(tmpdir(), "time-pages-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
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

interface Clock {
  readonly now: () => Date;
  readonly at: (hour: number, minute: number) => void;
}

/** The controlled clock over Friday 18 December 2026 in UTC. */
function controlledClock(): Clock {
  let instant = Date.UTC(2026, 11, 18, 9, 0);
  return {
    now: () => new Date(instant),
    at: (hour: number, minute: number) => {
      instant = Date.UTC(2026, 11, 18, hour, minute);
    },
  };
}

/** One store and one registered server sharing the controlled clock. */
async function startApp(clock: Clock): Promise<{ store: Store; base: string }> {
  const store = await openStore(tempDir(), { now: clock.now });
  opened.push(store);
  const routes: Routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, base: server.origin };
}

/** North / Build / Launch priced at $100, South / Support priced at $100, prefix DEMO. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO", weekly_target_hours: 25 });
}

describe("registered Time pages", () => {
  it("runs the controlled-clock D3 sequence from start to invoice preview", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);

    // Start at 09:00 on project-1 from the Time page's own guarded target.
    const started = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "Project preparation", startedAt: "" },
    });
    assert.equal(started.status, 303);
    assert.equal(started.headers.location, "/time");
    const running = store.snapshot().runningTimer;
    assert.ok(running !== null && running !== undefined, "the timer started");
    const startedAt = running.startedAt;

    // The running timer is visible on the ledger, /tasks and the client page.
    for (const path of ["/time", "/tasks", "/clients/client-1"]) {
      const page = await send(base, { path });
      assert.equal(page.status, 200, `${path} answers 200`);
      assert.match(page.body, /data-timer="1"/, `${path} shows the live timer bar`);
    }

    // Pause at 09:10, resume at 09:20, stop at 09:42.
    clock.at(9, 10);
    const paused = await send(base, { method: "POST", path: "/time/timer/pause", form: { startedAt } });
    assert.equal(paused.status, 303);
    assert.equal(paused.headers.location, "/time");
    clock.at(9, 20);
    const resumed = await send(base, { method: "POST", path: "/time/timer/resume", form: { startedAt } });
    assert.equal(resumed.status, 303);
    clock.at(9, 42);
    const stopped = await send(base, { method: "POST", path: "/time/timer/stop", form: { startedAt, description: "Project preparation" } });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.location, "/time/time-1", "the stop redirects to the committed entry's own page");

    const draft = (store.snapshot().timeEntries ?? []).find((entry) => entry.id === "time-1");
    assert.ok(draft !== undefined, "the stopped session saved one draft");
    assert.equal(draft.minutes, 32, "32 active minutes across the pause");
    assert.equal(draft.state, "draft");

    // The draft is visible on the ledger with its fragment target.
    const ledger = await send(base, { path: "/time" });
    assert.equal(ledger.status, 200);
    assert.match(ledger.body, /data-draft-entry="time-1"/);
    assert.match(ledger.body, /href="#time-1"/);

    // Confirm it as Project preparation from the fragment editor's own target.
    const confirmed = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", state: "confirmed", description: "Project preparation" },
    });
    assert.equal(confirmed.status, 303);
    assert.equal(confirmed.headers.location, "/time");

    const entry = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === "time-1");
    assert.equal(entry?.state, "confirmed");

    // The confirmed entry appears in that client's unbilled group.
    const unbilled = await send(base, { path: "/time" });
    assert.match(unbilled.body, /data-unbilled-entry="time-1"/);
    assert.match(unbilled.body, /data-unbilled-client="client-1"/);

    // The populated invoice preview includes it and its rate totals $100.
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    assert.match(preview.body, /data-invoice-review/);
    assert.match(preview.body, /Project preparation/);
    assert.match(preview.body, /data-invoice-amount>\$\d/);
    assert.match(preview.body, /data-invoice-summary>0\.5 hours · 1 entry · 1 client</);
    assert.match(preview.body, /DEMO-12/);
  });

  it("renders the memo heading with a Back to Time link and the full-width period form", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const memo = await send(base, { path: "/time/invoice-memo" });
    assert.equal(memo.status, 200);
    assert.match(memo.body, /data-memo-heading="inv"/);
    const back = /<a [^>]*href="\/time"[^>]*data-back-to-time="inv"[^>]*>/.exec(memo.body);
    assert.ok(back !== null, "the heading carries a Back to Time link");
    assert.match(back![0], /class="[^"]*tl-time-link/);
    assert.match(memo.body, /<header class="tl-titlebar"/);
    assert.match(memo.body, /<h1>Invoice memo<\/h1>/);
    assert.match(memo.body, /data-invoice-period/);
  });

  it("corrects a Time settings refusal in place with the submitted values", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const refused = await send(base, {
      method: "POST",
      path: "/time/settings",
      form: { weekly_target_hours: "own", idle_prompt_minutes: "45", invoice_prefix: "DEMO" },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /data-time-editor/);
    assert.match(refused.body, /data-mode="settings"/);
    assert.match(refused.body, /name="weekly_target_hours"[^>]*value="own"/);
    assert.match(refused.body, /name="idle_prompt_minutes"[^>]*value="45"/);
    assert.match(refused.body, /action="\/time\/settings"/);
  });

  it("restores the invoice period form and compact rate editors on a refused preview", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-14",
      minutes: 60,
      kind: "build",
      rate: null,
      description: "Unpriced work",
      state: "confirmed",
    });
    const refused = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /data-invoice-period/);
    assert.match(refused.body, /data-unpriced-editors/);
    assert.match(refused.body, /data-unpriced-editor="time-1"/);
    assert.match(refused.body, /data-time-editor/);
    assert.match(refused.body, /action="\/time\/time-1"/);
  });

  it("returns a corrected Start timer form with populated placement controls", async () => {
    const clock = controlledClock();
    const { store, base } = await startApp(clock);
    await seed(store);
    const refused = await send(base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-9", kind: "build", note: "Planning", startedAt: "" },
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body, /data-time-error-form="timer-start"/);
    assert.match(refused.body, /name="projectId"/);
    assert.match(refused.body, /action="\/time\/timer\/start"/);
    assert.match(refused.body, /name="note" value="Planning"/);
  });
});
