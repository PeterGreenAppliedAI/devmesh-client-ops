import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { appRoutes, startServer, type Route, type Routes, type StartedServer } from "../src/server.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ui-stylesheet-"));
  roots.push(dir);
  return dir;
}

/**
 * The digest the test expects, derived here independently of the module under
 * test: the lowercase SHA-256 hex digest of the exact UTF-8 bytes of the
 * current UI_STYLE, and the URL built from it.
 */
function expectedDigest(): string {
  return createHash("sha256").update(Buffer.from(UI_STYLE, "utf8")).digest("hex");
}

function expectedPath(): string {
  return "/assets/ui-" + expectedDigest() + ".css";
}

/** A different hexadecimal digit than one already chosen: 0 unless it is 0. */
function otherDigit(digit: string): string {
  return digit === "0" ? "1" : "0";
}

/** A reply read as raw bytes, so the stylesheet body is compared byte for byte. */
interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

/** Send one request over the listener and keep the response body as a Buffer. */
function request(
  origin: string,
  path: string,
  options: { method?: string; host?: string | null; origin?: string | null; body?: string } = {},
): Promise<Reply> {
  const url = new URL(origin);
  const headers: Record<string, string> = {};
  if (options.host !== null) headers.host = options.host ?? url.host;
  if (options.origin !== undefined && options.origin !== null) headers.origin = options.origin;
  if (options.method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
  const body = options.body ?? "";
  headers["content-length"] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: options.method ?? "GET", path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

interface Fixture {
  readonly server: StartedServer;
  readonly store: Store;
  readonly hierarchyMatches: () => number;
  readonly snapshots: () => number;
}

/** One real store and one real listener on an ephemeral port, with counters. */
async function newFixture(): Promise<Fixture> {
  let matches = 0;
  let snapshots = 0;
  const inner = await openStore(tempDir());
  const store: Store = {
    snapshot: () => {
      snapshots += 1;
      return inner.snapshot();
    },
    createClient: (input) => inner.createClient(input),
    updateClient: (id, edit) => inner.updateClient(id, edit),
    createEngagement: (input) => inner.createEngagement(input),
    updateEngagement: (id, edit) => inner.updateEngagement(id, edit),
    createProject: (input) => inner.createProject(input),
    updateProject: (id, edit) => inner.updateProject(id, edit),
    createTask: (input) => inner.createTask(input),
    updateTask: (id, edit) => inner.updateTask(id, edit),
    addTaskNote: (id, text) => inner.addTaskNote(id, text),
    createItem: (input) => inner.createItem(input),
    updateItem: (id, edit) => inner.updateItem(id, edit),
    createMeeting: (input) => inner.createMeeting(input),
    updateMeeting: (id, edit) => inner.updateMeeting(id, edit),
    setArchived: (kind, id, archived) => inner.setArchived(kind, id, archived),
    updateTimeSettings: (edit) => inner.updateTimeSettings(edit),
    createTimeEntry: (input) => inner.createTimeEntry(input),
    updateTimeEntry: (id, edit) => inner.updateTimeEntry(id, edit),
    setTimeEntriesInvoice: (ids, invoiceNumber, reviewed) =>
      inner.setTimeEntriesInvoice(ids, invoiceNumber, reviewed),
    clearTimeEntryInvoice: (id) => inner.clearTimeEntryInvoice(id),
    startTimer: (input) => inner.startTimer(input),
    pauseTimer: () => inner.pauseTimer(),
    resumeTimer: () => inner.resumeTimer(),
    stopTimer: (input) => inner.stopTimer(input),
    correctTimerEntryEnd: (id, endedAt, edit) => inner.correctTimerEntryEnd(id, endedAt, edit),
    getRunningTimer: (now) => inner.getRunningTimer(now),
    listTasks: (filter) => inner.listTasks(filter),
    moveTask: (id, status, scope, expected) => inner.moveTask(id, status, scope, expected),
    listItems: (filter) => inner.listItems(filter),
    listMeetings: (filter) => inner.listMeetings(filter),
    close: () => inner.close(),
  };
  // A counting hierarchy matcher. It matches no path (so every path it is
  // consulted for stays unregistered), and it counts each consultation: a
  // built-in asset request must not reach it, and neither may the store's
  // snapshot be read for one.
  const hierarchyRoute: Route = { method: "GET", render: () => ({ status: 200, body: "hierarchy\n" }) };
  const app = appRoutes(store);
  const routes: Routes = {
    home: app.home,
    health: app.health,
    hierarchy: {
      match: () => {
        matches += 1;
        return null;
      },
      route: () => hierarchyRoute,
    },
  };
  const server = await startServer({ store, port: 0, routes });
  return { server, store, hierarchyMatches: () => matches, snapshots: () => snapshots };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.server.close();
  await fixture.store.close();
}

describe("the shared stylesheet at its content-hashed URL", () => {
  it("derives the asset path from the current UI_STYLE bytes", () => {
    const digest = expectedDigest();
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(UI_STYLESHEET_PATH, expectedPath());
  });

  it("serves the exact bytes with the private immutable cache policy", async () => {
    const fixture = await newFixture();
    try {
      const reply = await request(fixture.server.origin, expectedPath());
      const expected = Buffer.from(UI_STYLE, "utf8");

      assert.equal(reply.status, 200);
      assert.equal(reply.body.byteLength, expected.byteLength);
      assert.ok(reply.body.equals(expected), "the response body is the sheet's own bytes");
      assert.equal(reply.headers["content-type"], "text/css; charset=utf-8");
      assert.equal(reply.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(reply.headers["content-length"], String(expected.byteLength));
      assert.equal(reply.headers["content-disposition"], undefined);

      // The asset bypassed the hierarchy matcher and read no snapshot.
      assert.equal(fixture.hierarchyMatches(), 0);
      assert.equal(fixture.snapshots(), 0);
    } finally {
      await closeFixture(fixture);
    }
  });

  it("keeps ordinary pages cacheless and refuses a changed digest as unregistered", async () => {
    const fixture = await newFixture();
    try {
      const stylesheet = await request(fixture.server.origin, expectedPath());
      assert.equal(stylesheet.status, 200);

      const health = await request(fixture.server.origin, "/health");
      assert.equal(health.status, 200);
      assert.match(String(health.headers["content-type"]), /^text\/html/);
      assert.equal(health.headers["cache-control"], "no-store");
      assert.match(health.body.toString("utf8"), /ok/);

      // The first digest digit becomes a different hexadecimal digit, so the
      // requested name always differs from the served one.
      const digest = expectedDigest();
      const changed = otherDigit(digest[0]) + digest.slice(1);
      assert.notEqual(changed, digest);
      const missing = await request(fixture.server.origin, "/assets/ui-" + changed + ".css");
      assert.equal(missing.status, 404);
      assert.equal(missing.headers["cache-control"], "no-store");
      assert.equal(missing.headers["content-disposition"], undefined);
    } finally {
      await closeFixture(fixture);
    }
  });

  it("refuses a query, an extra segment, a POST and a foreign Host without caching the refusal", async () => {
    const fixture = await newFixture();
    try {
      const origin = fixture.server.origin;
      const path = expectedPath();

      // The query is never a route input: the shell matches the query-free
      // path, so a query-bearing request reaches the same built-in asset and
      // the same fixed headers, and no query changes the served bytes.
      const query = await request(origin, path + "?v=1");
      assert.equal(query.status, 200);
      assert.ok(query.body.equals(Buffer.from(UI_STYLE, "utf8")));
      assert.equal(query.headers["cache-control"], "public, max-age=31536000, immutable");

      // The existing valid-Origin form POST convention to the GET-only asset:
      // the method refusal names the one method the asset accepts.
      const post = await request(origin, path, { method: "POST", origin, body: "name=Ada" });
      assert.equal(post.status, 405);
      assert.equal(post.headers["allow"], "GET");
      assert.equal(post.headers["cache-control"], "no-store");
      assert.ok(post.body.byteLength > 0);

      // A refused authority never reaches the asset.
      const foreign = await request(origin, path, { host: "evil.example" });
      assert.equal(foreign.status, 403);
      assert.equal(foreign.headers["cache-control"], "no-store");
      assert.notEqual(foreign.headers["content-type"], "text/css; charset=utf-8");

      // None of the requests above consulted the hierarchy matcher, and none
      // read the store's snapshot.
      assert.equal(fixture.hierarchyMatches(), 0);
      assert.equal(fixture.snapshots(), 0);

      // An extra path segment is a different path, not the asset: it follows
      // the ordinary dispatch, reaches the hierarchy matcher once, matches
      // nothing here and is refused without being made cacheable.
      const deeper = await request(origin, path + "/extra");
      assert.equal(deeper.status, 404);
      assert.equal(deeper.headers["cache-control"], "no-store");
      assert.equal(fixture.hierarchyMatches(), 1);
    } finally {
      await closeFixture(fixture);
    }
  });
});
